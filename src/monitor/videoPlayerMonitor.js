/**
 * Video Player Status Monitor.
 * Singleton that polls a set of network video players (VLC, MPC-HC/BE, ...)
 * Copyright (C) 2026 Ratan M. Kyeno <matt@prayam.com>
 * Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-only).
 * @author Ratan M. Kyeno
 * @license AGPL-3.0-only
 */
'use strict'

import fs from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'

import ConfigService from '../service/configService.js'
import LoggerService from '../service/loggerService.js'
import DatabaseService from '../service/databaseService.js'
import EventBus from '../service/eventBus.js'
import StateService from '../service/stateService.js'
import I18nLoader from '../service/i18nLoader.js'
import SequenceContainer from '../sequence/container/sequenceContainer.js'
import AnnouncementPipeline from '../lib/announcementPipeline.js'
import TtsProfiles from '../lib/ttsProfiles.js'
import PROJECT_ROOT from '../lib/projectRoot.js'
import NetworkPresence from './networkPresence.js'

import VlcProvider from './providers/vlc.js'
import MpcProvider from './providers/mpc.js'


/** Interval between video-player sweeps in milliseconds (4 seconds).
 * @type {number} */
const CHECK_INTERVAL_MS = 4_000

const END_FRAME_IDLE_MS = 15 * 60_000
const MAX_END_FRAME_POLL_GAP_MS = 3 * CHECK_INTERVAL_MS

/** Consecutive fetch failures before an online host is declared `offline` (raw detail:
 * @type {number} */
const FAILURE_STRIKES = 3

/** Presence label (NetworkPresence.getPresence) meaning the host is known to
 * @type {string} */
const PRESENCE_OFFLINE = 'offline'

/** Published status representing "no usable player signal". Two raw conditions enumerate to it:
 * @type {string} */
const STATUS_OFFLINE = 'offline'

/** Human-readable description of a raw offline detail for log lines.
 * @param {string|null|undefined} rawStatus - Raw observation ('unreachable', null = presence-offline / no data)
 * @returns {string} Description used in logs */
function describeRawDetail(rawStatus) {
    if (rawStatus === 'unreachable') return 'player not answering'
    if (rawStatus == null) return 'host offline / no signal'
    return String(rawStatus)
}

/** Normalize a status read from durable history onto the current published vocabulary: raw detail.
 * @param {string|null|undefined} value - Stored label
 * @returns {string} Published status */
function normalizeStoredStatus(value) {
    if (value == null || value === 'unreachable' || value === 'unknown') return STATUS_OFFLINE
    return value
}

/** Provider registry mapping a parser name to its provider class.
 * @type {Record<string, Function>} */
const PROVIDERS = {
    vlc: VlcProvider,
    mpc: MpcProvider
}

/** Default dwell window in milliseconds before a continuously-playing title is treated as an active
 * @type {number} */
const DEFAULT_PLAYBACK_SETTLE_MS = 60_000

/** Active playback-settle threshold in ms. Module-scoped (not a frozen instance field) so tests and
 * @type {number} */
let playbackSettleMs = DEFAULT_PLAYBACK_SETTLE_MS

/** Clock source for settle-window math. Defaults to Date.now(); swappable in tests (_setClock) for
 * @type {() => number} */
let nowFn = () => Date.now()

//  SVideoPlayerMonitor (singleton)

/** Monitors network video players and publishes normalized status transitions. */
class SVideoPlayerMonitor {

    instance

    /** Parsed network configuration object.
     * @type {Object} */
    #config = {}

    /** Video-player definitions keyed by host name.
     * @type {Record<string, {host: string, port: number, path: string, parser: string}>} */
    #videoPlayers = {}

    /** Interval timer handle for periodic sweeps.
     * @type {NodeJS.Timer|null} */
    #timer = null

    /** Re-entrancy guard so overlapping sweeps never run concurrently.
     * @type {boolean} */
    #checking = false

    /** Per-host consecutive-failure strike counter.
     * @type {Map<string, number>} */
    #failCounts = new Map()

    /** In-process last-known published status per host. This process is the sole writer while
     * @type {Map<string, string>} */
    #statuses = new Map()

    /** In-process last-known RAW offline detail per host ('unreachable' = player not answering,
     * @type {Map<string, string|null>} */
    #rawDetails = new Map()

    /** Per-host end-frame dwell and one-shot latch; deliberately not persisted. */
    #endFrameIdle = new Map()


    /** Synchronous singleton constructor.
     * @return {this} */
    constructor() {
        if (!SVideoPlayerMonitor.instance) SVideoPlayerMonitor.instance = this
        return SVideoPlayerMonitor.instance
    }

    //  -- Lifecycle --------------------------------------------------------

    /** Initialize the video-player monitor.
     * @param {Object} [configOverride] - Optional network-config object override
     * @async */
    async init(configOverride) {
        const networkConfig = ConfigService.section('network')
        const config = configOverride ?? (networkConfig ? networkConfig.toJSON() : {})
        this.#config = config

        //  Validate entries up front so a malformed definition warns once here.
        this.#videoPlayers = {}
        for (const [host, entry] of Object.entries(config.videoPlayers ?? {})) {
            const problem = this.#validatePlayerEntry(entry)
            if (problem) {
                LoggerService.warn(`Ignoring video player "${host}": ${problem}`, 'VideoPlayerMonitor')
                continue
            }

            // Resolve the endpoint IP: an explicit "host" wins.
            const resolvedHost = entry.host ?? config.computers?.[host]
            if (typeof resolvedHost !== 'string' || resolvedHost.trim() === '') {
                LoggerService.error(
                    `Ignoring video player "${host}": no "host" key and no matching "computers" entry to resolve it from`,
                    'VideoPlayerMonitor'
                )
                continue
            }
            const { end_frame_shutdown: shutdown, ...endpoint } = entry
            this.#videoPlayers[host] = { ...endpoint, host: resolvedHost }
            if (shutdown != null) {
                if (entry.parser !== 'mpc' || typeof shutdown.sequence !== 'string' || !shutdown.sequence.trim()) {
                    LoggerService.warn(`Ignoring end_frame_shutdown for "${host}": requires the mpc parser and a sequence name`, 'VideoPlayerMonitor')
                } else {
                    this.#videoPlayers[host].end_frame_shutdown = { ...shutdown, sequence: shutdown.sequence.trim() }
                }
            }
        }

        const hosts = Object.keys(this.#videoPlayers)
        if (hosts.length === 0) {
            LoggerService.info('No video players configured (videoPlayers section empty or invalid)', 'VideoPlayerMonitor')
            return
        }

        //  Hosts not listed under any pingable network.yaml category never get.
        const pingable = new Set(NetworkPresence.getNetworkDevices().map((d) => d.name))
        for (const host of hosts) {
            if (!pingable.has(host)) {
                LoggerService.info(
                    `Video player "${host}" is not listed in any network.yaml ping category; polling it directly without presence pre-gating`,
                    'VideoPlayerMonitor'
                )
            }
        }

        //  Seed the in-memory cache from durable history so a value that did not change.
        if (DatabaseService.isAvailable()) {
            await Promise.all(hosts.map(async (host) => {
                const stored = await DatabaseService.getCurrent('videoPlayer', host)
                if (stored != null) this.#statuses.set(host, normalizeStoredStatus(stored))
            }))
        }

        this.#timer = setInterval(() => {
            void this.#checkAll()
        }, CHECK_INTERVAL_MS)

        //  Kick off an immediate first sweep so status is available.
        void this.#checkAll()

        LoggerService.info(
            `Video player monitor started (${hosts.length} player(s): ${hosts.join(', ')})`,
            'VideoPlayerMonitor'
        )
    }

    /** Stop the periodic sweep. */
    stop() {
        this.#endFrameIdle.clear()
        if (this.#timer) {
            clearInterval(this.#timer)
            this.#timer = null
            LoggerService.info('Video player monitor stopped', 'VideoPlayerMonitor')
        }
    }

    //  -- Public API -------------------------------------------------------

    /** Trigger an immediate sweep of all configured video players.
     * @returns {Promise<void>} */
    async checkNow() {
        await this.#checkAll()
    }

    /** Get the automation-effective status for a host.
     * @param {string} host - Host name as configured in network.yaml
     * @returns {Promise<string|null>} `playing`/`paused`/`stopped`/`offline`, or null when nothing is recorded */
    async getStatus(host) {
        //  In-memory map first: while running, this process is the only writer.
        if (this.#statuses.has(host)) {
            return this.#statuses.get(host) ?? null
        }
        const value = await DatabaseService.getCurrent('videoPlayer', host)
        return value == null ? null : normalizeStoredStatus(value)
    }

    /** The configured video-player definitions keyed by host name.
     * @returns {Record<string, {host: string, port: number, path: string, parser: string}>} */
    getVideoPlayers() {
        return this.#videoPlayers
    }

    /** List of configured host names.
     * @returns {string[]} */
    getHostNames() {
        return Object.keys(this.#videoPlayers)
    }

    /** Directly seed a host's status for testing.
     * @param {string} host - Host name
     * @param {string|null} status - Status; legacy/raw labels (`unreachable`, `unknown`, null) normalize to `offline`
     * @returns {Promise<void>} */
    async setTestStatus(host, status) {
        const published = normalizeStoredStatus(status)
        this.#statuses.set(host, published)
        this.#rawDetails.set(host, status === published ? published : status)
        await DatabaseService.recordTransition({ domain: 'videoPlayer', subject: host, toState: published })
    }

    /** Test/config hook: apply a single playback observation through the same settle logic a live.
     * @param {string} host - Host name
     * @param {string|null} status - Raw provider status ('playing'|'paused'|'stopped'|'unreachable'), or null when offline/unknown
     * @param {string|null} [title] - Media title captured by the provider (or null)
     * @returns {Promise<void>} */
    async recordObservation(host, status, title = null) {
        await this.#observe(host, status, title)
    }

    /** Test/config hook: override the playback-settle dwell window in milliseconds.
     * @param {number} ms - Settle threshold; must be a finite non-negative number */
    _setPlaybackSettleMs(ms) {
        if (!Number.isFinite(ms) || ms < 0) throw new Error('playback settle ms must be a finite non-negative number')
        playbackSettleMs = ms
    }

    /** Test/config hook: replace the clock used for settle-window math (e.g., a controllable fake).
     * @param {(() => number)|null} fn - Clock function returning epoch-ms, or null to reset */
    _setClock(fn) {
        nowFn = typeof fn === 'function' ? fn : () => Date.now()
    }

    //  -- Private helpers --------------------------------------------------

    /** Sweep every configured host in parallel. A re-entrancy guard ensures at
     * @private */
    async #checkAll() {
        if (this.#checking) return
        this.#checking = true
        try {
            const checks = Object.entries(this.#videoPlayers).map(
                ([host, cfg]) => this.#checkOne(host, cfg)
            )
            await Promise.allSettled(checks)
        } finally {
            this.#checking = false
        }
    }

    /** Check a single host: presence gate, fetch, parse, capture the media title, then apply one.
     * @private
     * @param {string} host - Host name
     * @param {{host: string, port: number, path: string, parser: string}} cfg - Endpoint config */
    async #checkOne(host, cfg) {
        //  Presence gate: skip polling only when the host is *known* offline --
        const presence = await NetworkPresence.getPresence(host)
        if (presence === PRESENCE_OFFLINE) {
            this.#interruptEndFrameDwell(host)
            await this.#observe(host, null, null)
            return
        }

        const provider = this.#getProvider(cfg)
        if (!provider) {
            LoggerService.warn(`Unknown parser "${cfg.parser}" for video player "${host}"`, 'VideoPlayerMonitor')
            return
        }

        try {
            const body = await provider.fetch(cfg)
            const status = provider.parse(body)
            const title = typeof provider.extractTitle === 'function' ? provider.extractTitle(body) : null
            const timeline = cfg.end_frame_shutdown ? provider.extractIdleTimeline(body) : null
            this.#failCounts.set(host, 0)
            await this.#observe(host, status, title)
            if (cfg.end_frame_shutdown && this.#timer && !StateService.get('lifecycle.shuttingDown')) {
                this.#observeEndFrame(host, cfg.end_frame_shutdown, status, timeline)
            }
        } catch (error) {
            this.#interruptEndFrameDwell(host)
            const strikes = (this.#failCounts.get(host) ?? 0) + 1
            this.#failCounts.set(host, strikes)
            if (strikes >= FAILURE_STRIKES) {
                //  Player stopped answering -- treat it as gone and reset the watch session.
                await this.#observe(host, 'unreachable', null)
            } else {
                //  Keep the previous effective status AND the existing watch session to avoid.
                LoggerService.debug(
                    `${host}: status fetch failed (${strikes}/${FAILURE_STRIKES}): ${error.message}`,
                    'VideoPlayerMonitor'
                )
            }
        }
    }

    /** Drop unconfirmed dwell time, but never re-send a toggle just because a reply was lost.
     * @private
     * @param {string} host - Host name */
    #interruptEndFrameDwell(host) {
        if (!this.#endFrameIdle.get(host)?.attempted) this.#endFrameIdle.delete(host)
    }

    /** Update the one-shot idle timer from a fresh, raw player observation.
     * @private
     * @param {string} host - Host name
     * @param {Object} cfg - end_frame_shutdown config block (sequence, use_ai, optional TTS profile/overrides)
     * @param {string} status - Raw provider status ('playing'|'paused'|'stopped')
     * @param {{media: string, atEnd: boolean}|null} timeline - Idle timeline evidence (loaded file and end flag), or null when not determinable */
    #observeEndFrame(host, cfg, status, timeline) {
        const previous = this.#endFrameIdle.get(host)
        if (!timeline?.atEnd) {
            // A stopped/rewound response may be the result of shutdown itself.
            if (status === 'playing' || (timeline && timeline.media !== previous?.media)) this.#endFrameIdle.delete(host)
            else this.#interruptEndFrameDwell(host)
            return
        }

        const { media } = timeline
        const now = nowFn()
        if (previous?.media === media && previous.attempted) return
        if (previous?.media !== media || now < previous.lastSeen || now - previous.lastSeen > MAX_END_FRAME_POLL_GAP_MS) {
            this.#endFrameIdle.set(host, { media, since: now, lastSeen: now, attempted: false })
            return
        }
        previous.lastSeen = now
        if (now - previous.since < END_FRAME_IDLE_MS) return

        previous.attempted = true
        // A slow sequence or AI request must not block the player sweep.
        void this.#shutdownAtEndFrame(host, cfg).catch((error) => {
            LoggerService.warn(`${host}: end-frame shutdown or announcement failed: ${error.message}`, 'VideoPlayerMonitor')
        })
    }

    /** Attempt the configured OFF sequence once and report dispatch, not power state.
     * @private
     * @param {string} host - Host name
     * @param {Object} cfg - end_frame_shutdown config block (sequence, use_ai, optional TTS profile/overrides) */
    async #shutdownAtEndFrame(host, cfg) {
        const sequence = SequenceContainer.resolveSequence(cfg.sequence)
        if (!sequence || !await sequence.run('OFF')) {
            LoggerService.warn(`${host}: end-frame OFF sequence "${cfg.sequence}" did not run`, 'VideoPlayerMonitor')
            return
        }
        const complete = sequence.getLastRunResult()?.status === 'completed'
        if (!complete) LoggerService.warn(`${host}: end-frame OFF sequence reported unconfirmed or failed steps`, 'VideoPlayerMonitor')
        if (!this.#timer || StateService.get('lifecycle.shuttingDown')) return
        await AnnouncementPipeline.announce({
            bundle: this.#loadShutdownBundle(),
            section: complete ? 'dispatched' : 'unconfirmed',
            label: 'VideoPlayerMonitor',
            useAi: cfg.use_ai !== false,
            allowTools: false,
            ttsOptions: TtsProfiles.resolve(cfg)
        })
    }

    /** Load the locale's user bundle or shipped template, with English as a fallback.
     * @private
     * @returns {Object} Merged announcement bundle with 'dispatched' and 'unconfirmed' sections */
    #loadShutdownBundle() {
        const root = path.join(PROJECT_ROOT, 'etc', 'i18n')
        let bundle = {}
        for (const locale of new Set(['en_US', I18nLoader.getLocale()])) {
            for (const suffix of ['.dist', '']) {
                const file = path.join(root, locale, `video-player.yaml${suffix}`)
                try {
                    const doc = parseDocument(fs.readFileSync(file, 'utf8'))
                    if (doc.errors.length) throw doc.errors[0]
                    const data = doc.toJS()
                    for (const section of ['dispatched', 'unconfirmed']) {
                        bundle[section] = { ...bundle[section], ...data?.[section] }
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') LoggerService.warn(`Cannot load ${file}: ${error.message}`, 'VideoPlayerMonitor')
                }
            }
        }
        return bundle
    }

    /** Apply one playback observation to a host's watch-session state machine.
     * @private
     * @param {string} host - Host name
     * @param {string|null} rawStatus - Provider status ('playing'|'paused'|'stopped'|'unreachable'), or null when offline/unknown
     * @param {string|null} title - Media title captured by the provider, or null */
    async #observe(host, rawStatus, title) {
        const now = nowFn()
        const keyTitle = `videoPlayer.${host}.title`
        const keySince = `videoPlayer.${host}.sinceMs`
        const keySettled = `videoPlayer.${host}.settled`

        let effective
        if (rawStatus === 'playing') {
            const t = typeof title === 'string' && title.trim() !== '' ? title : null
            const prevTitle = StateService.get(keyTitle)
            const prevSince = StateService.get(keySince)
            const prevSettled = StateService.get(keySettled) === true

            if (prevTitle !== t || prevSince == null) {
                //  New/different media (or no prior session): start a fresh dwell clock.
                StateService.set(keyTitle, t)
                StateService.set(keySince, now)
                StateService.set(keySettled, false)
                effective = 'stopped'
            } else if (prevSettled) {
                //  Already watching this same title -- stays active immediately on resume/continue.
                effective = 'playing'
            } else if ((now - prevSince) >= playbackSettleMs) {
                //  Continuous same-title play just crossed the settle window -> actively watching.
                StateService.set(keySettled, true)
                effective = 'playing'
                LoggerService.info(
                    `${host}: "${t ?? '(untitled)'}" playing continuously for ${Math.round((now - prevSince) / 1000)}s -- dark mode/suppression active`,
                    'VideoPlayerMonitor'
                )
            } else {
                //  Still within the settle window: keep settling, report as not-yet-playing.
                effective = 'stopped'
            }
        } else if (rawStatus === 'paused') {
            // A pause before settling breaks "continuous play": reset the watch session.
            if (StateService.get(keySettled) !== true) this.#clearSession(keyTitle, keySince, keySettled)
            effective = 'paused'
        } else {
            //  stopped / unreachable / offline(null): clear any in-progress watch session.
            this.#clearSession(keyTitle, keySince, keySettled)
            effective = rawStatus   // 'stopped'|'unreachable'|null
        }

        // Publish the enumerated status: 'unreachable' (player not answering) and null.
        const published = effective === null || effective === 'unreachable' ? STATUS_OFFLINE : effective
        await this.#setStatus(host, published, effective)
    }

    /** Clear a host's watch-session state from StateService (title / start time / settled flag).
     * @private
     * @param {string} keyTitle - StateService title key
     * @param {string} keySince - StateService sinceMs key
     * @param {string} keySettled - StateService settled key */
    #clearSession(keyTitle, keySince, keySettled) {
        StateService.delete(keyTitle)
        StateService.delete(keySince)
        StateService.delete(keySettled)
    }

    /** Validate one videoPlayers entry from network.yaml.
     * @private
     * @param {*} entry - Raw entry value
     * @returns {string|null} Problem description, or null when valid */
    #validatePlayerEntry(entry) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return 'entry must be an object with port/path/parser keys'
        }
        if (entry.host != null && (typeof entry.host !== 'string' || entry.host.trim() === '')) {
            return '"host" is optional but, when present, must be a non-empty string'
        }
        if (!Number.isFinite(entry.port) || entry.port <= 0 || entry.port > 65535) {
            return '"port" must be a number between 1 and 65535'
        }
        if (typeof entry.path !== 'string' || !entry.path.startsWith('/')) {
            return '"path" must be a string starting with "/"'
        }
        if (!PROVIDERS[entry.parser]) {
            return `"parser" must be one of: ${Object.keys(PROVIDERS).join(', ')}`
        }
        return null
    }

    /** Instantiate the provider for a host's parser name.
     * @private
     * @param {{parser: string}} cfg - Endpoint config
     * @returns {Object|null} Provider instance, or null for an unknown parser */
    #getProvider(cfg) {
        const ProviderClass = PROVIDERS[cfg?.parser]
        return ProviderClass ? new ProviderClass() : null
    }

    /** Store an automation-effective status for a host, persist the transition durably via SQLite.
     * @private
     * @param {string} host - Host name
     * @param {string} status - Published status ('playing'|'paused'|'stopped'|'offline')
     * @param {string|null} [rawDetail=null] - Raw observation behind the status ('unreachable', null = host offline / no data) */
    async #setStatus(host, status, rawDetail = null) {
        const prev = this.#statuses.get(host)
        const prevRaw = this.#rawDetails.get(host)

        if (prev === status) {
            // Published status unchanged; only the raw offline detail can differ.
            if (prevRaw !== rawDetail) {
                this.#rawDetails.set(host, rawDetail)
                const prevText = describeRawDetail(prevRaw)
                const nextText = describeRawDetail(rawDetail)
                if (prevText !== nextText) {
                    LoggerService.debug(
                        `${host}: ${status} detail ${prevText} -> ${nextText} (status unchanged)`,
                        'VideoPlayerMonitor'
                    )
                }
            }
            return
        }

        this.#statuses.set(host, status)
        this.#rawDetails.set(host, rawDetail)

        //  Persist durably and use the store as the change baseline so an unchanged state.
        const result = await DatabaseService.recordTransition({ domain: 'videoPlayer', subject: host, toState: status })
        if (!result.changed && DatabaseService.isAvailable()) return

        LoggerService.info(
            `Video player ${host}: ${prev ?? 'unknown'} -> ${status}` +
            (status === STATUS_OFFLINE ? ` (${describeRawDetail(rawDetail)})` : ''),
            'VideoPlayerMonitor'
        )
        EventBus.publish(`videoPlayer:${host}`)
    }
}

//  Export frozen singleton.

/** Frozen singleton instance of the video-player monitor. */
const VideoPlayerMonitor = new SVideoPlayerMonitor()
Object.freeze(VideoPlayerMonitor)
export default VideoPlayerMonitor