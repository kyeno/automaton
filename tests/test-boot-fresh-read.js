/**
 * Post-reboot regression tests (Bug 1 + Bug 2).
 *
 * Bug 1 -- MQTT sensors were not re-read after a reboot, so automation decisions ran against
 *   stale cached illuminance. DeviceBase.init() now requests a fresh read for opted-in devices
 *   (sensors) by publishing an empty payload to <prefix>/<name>/get; the cached value keeps
 *   serving the UI until the fresh report lands and refreshes #stateLast via handleMqttMessage.
 *
 * Bug 2 -- doc/configuration.md claimed forced runs "retain human cooldowns". They do not:
 *   checkAndLogHumanInteraction() returns false early when bypassCooldown is set, so a forced
 *   restore dispatches even right after a human touched the device. Video suppression is the
 *   guard that IS retained. This pins the cooldown-bypass half through the real dispatch path;
 *   the silence/once-marker half is covered by test-automation-force.js.
 *
 * Uses a Mock MqttService and a stubbed Redis cooldown lookup; no broker or live Redis needed.
 *
 * Copyright (C) 2026 Ratan M. Kyeno <matt@prayam.com>
 * Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-only).
 *
 * @author Ratan M. Kyeno
 * @license AGPL-3.0-only
 */
import { config } from 'dotenv'
config()

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import ConfigService from '../src/service/configService.js'
import LoggerService from '../src/service/loggerService.js'
import CacheService from '../src/service/cacheService.js'
import Sensor from '../src/device/type/sensor.js'
import Mechanism from '../src/device/type/mechanism.js'
import RuleBasedAutomationBase from '../src/automation/base/ruleBasedAutomationBase.js'
import DeviceCommandSource from '../src/enum/deviceCommandSource.js'

// Set minimal env vars so ConfigService won't throw on missing required keys
process.env['MQTT_URL'] = process.env['MQTT_URL'] || 'mqtt://localhost:1883'
process.env['MQTT_PREFIX'] = process.env['MQTT_PREFIX'] || 'zigbee2mqtt'
process.env['REDIS_URL'] = process.env['REDIS_URL'] || 'redis://192.168.1.1:6379'
process.env['CONFIG_PATH'] = process.env['CONFIG_PATH'] || './etc/automaton.yaml'

await ConfigService.init()
LoggerService.init()

let passed = 0
let failed = 0

/** @param {boolean} condition @param {string} label */
function assert(condition, label) {
    if (condition) {
        console.log(`  \u2713 ${label}`)
        passed++
    } else {
        console.error(`  \u2717 ${label}`)
        failed++
    }
}

/** @param {number} ms */
async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Mock MqttService -- records raw payloads (a fresh-read request publishes an
// empty string, which must not be JSON.parsed here).
// ---------------------------------------------------------------------------
class MockMqttService {
    #callbacks = new Map()

    constructor() {
        this.connected = true
        /** @type {Array<{topic: string, payload: string}>} */
        this.published = []
    }

    getPrefix() { return 'zigbee2mqtt' }

    isConnected() { return this.connected }

    /** @param {string} topic @param {Function} callback */
    subscribe(topic, callback) {
        this.#callbacks.set(topic, callback)
        return () => { this.#callbacks.delete(topic) }
    }

    /** @param {string} topic @param {string} payloadStr */
    publish(topic, payloadStr) {
        this.published.push({ topic, payload: payloadStr })
    }

    /** Simulate a report arriving from zigbee2mqtt (NOT an echo of our own publish).
     * @param {string} deviceName @param {Object} payload */
    simulateExternalMessage(deviceName, payload) {
        const cb = this.#callbacks.get(`zigbee2mqtt/${deviceName}`)
        if (!cb) return
        cb(`zigbee2mqtt/${deviceName}`, JSON.stringify(payload))
    }
}

// ---------------------------------------------------------------------------
// A. Bug 1 -- boot-time fresh read for MQTT sensors
// ---------------------------------------------------------------------------

console.log('\n\u2500\u2500 A. Boot-time fresh read for MQTT sensors \u2500\u2500\n')

{
    const mqtt = new MockMqttService()
    const sensor = new Sensor('Salon Temperatura', '0xsens01', {})
    sensor.setMqttService(mqtt)
    await sensor.init()
    await sleep(10)

    const gets = mqtt.published.filter((p) => p.topic === 'zigbee2mqtt/Salon Temperatura/get')
    assert(gets.length === 1, 'sensor init() requests a fresh read via <prefix>/<name>/get')
    assert(gets[0]?.payload === '', 'fresh-read request carries an empty payload (z2m read convention)')
}

{
    const mqtt = new MockMqttService()
    const mech = new Mechanism('Salon Gniazdo', '0xmech01', {})
    mech.setMqttService(mqtt)
    await mech.init()
    await sleep(10)

    const gets = mqtt.published.filter((p) => p.topic.endsWith('/get'))
    assert(gets.length === 0, 'mechanism init() does NOT request a fresh read (gate is sensor-only)')
}

{
    const mqtt = new MockMqttService()
    const sensor = new Sensor('Balkon Swiatlo', '0xsens02', {})
    sensor.setMqttService(mqtt)
    await sensor.init()
    await sleep(10)

    // The fresh report z2m sends in response to the /get request lands on the state topic.
    mqtt.simulateExternalMessage('Balkon Swiatlo', { illuminance: 1234 })
    await sleep(10)
    assert(sensor.getStateLast()?.illuminance === 1234,
        'the fresh report refreshes getStateLast() so automation decisions use current lux')
// ---------------------------------------------------------------------------
// B. Bug 2 -- forced restore fires under an active human cooldown
// ---------------------------------------------------------------------------

/** Minimal device stand-in recording every command it receives. */
class CooldownProbeDevice {
    /** @returns {string} */
    getName() { return 'Cooldown Probe Target' }
    /** Not HUMAN -> the local-origin fallback fails open; the Redis path decides. @returns {string} */
    getStateOrigin() { return 'unknown' }
    /** @returns {string} */
    getStateLastAt() { return '' }
    /** @param {*} payload @param {*} source */
    receiveCommand(payload, source) { this.received.push({ payload, source }) }
    /** @type {Array<{payload: *, source: *}>} */
    received = []
}

/** Concrete rule-based automation wired to the fake device. */
class CooldownProbeAutomation extends RuleBasedAutomationBase {
    /**
     * @param {string} name - Automation display name
     * @param {string} cfgPath - Path to a YAML config file
     */
    constructor(name, cfgPath) {
        super({ name, configPath: cfgPath })
        this.device = new CooldownProbeDevice()
    }

    /** @returns {Map<string, CooldownProbeDevice>} */
    loadDevices() {
        return new Map([['cooldown_probe', this.device]])
    }

    /** @returns {{payload: string}} */
    resolveCommand() {
        return { payload: 'ON' }
    }
}

console.log('\n\u2500\u2500 B. Forced restore bypasses an active human cooldown \u2500\u2500\n')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automaton-boot-fresh-read-'))
const cacheProto = Object.getPrototypeOf(CacheService)
const origCooldown = cacheProto.getHumanCooldownRemaining

try {
    const cfgPath = path.join(tmpDir, 'cooldown-restore.yaml')
    fs.writeFileSync(cfgPath, [
        'rules:',
        "  - name: 'Restore probe'",
        '    action: "ON"',
    ].join('\n'))

    // Stub the Redis cooldown lookup: > 0 means an active human-interaction cooldown.
    cacheProto.getHumanCooldownRemaining = async () => 60_000

    const auto = new CooldownProbeAutomation('CooldownProbeAutomation', cfgPath)

    const before = auto.device.received.length
    await auto.execute({ trigger: 'videoPlayer:htpc' })
    assert(auto.device.received.length === before,
        'natural run defers to the active human-interaction cooldown')

    await auto.execute({ trigger: 'videoPlayer:htpc', force: true })
    assert(auto.device.received.length === before + 1,
        'forced restore dispatches despite the active human-interaction cooldown (Bug 2 contract)')
    assert(auto.device.received.at(-1)?.source === DeviceCommandSource.AUTOMATION,
        'the forced restore command is automation-sourced')
} finally {
    cacheProto.getHumanCooldownRemaining = origCooldown
    fs.rmSync(tmpDir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
}