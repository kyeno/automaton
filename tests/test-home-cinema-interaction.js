/** Regression: dom_pilot_4 button-4 double-click runs the Home Cinema sequence ON. */
'use strict'
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import LoggerService from '../src/service/loggerService.js'
import SequenceContainer from '../src/sequence/container/sequenceContainer.js'
import HomeCinemaInteraction from '../etc/interaction/homeCinemaInteraction.js'

const proto = value => Object.getPrototypeOf(value)
mock.method(proto(LoggerService), 'info', () => {})
mock.method(proto(LoggerService), 'warn', () => {})

const calls = []
mock.method(proto(SequenceContainer), 'callCommand', async (slug, command) => {
    calls.push([slug, command])
    return true
})

const interaction = new HomeCinemaInteraction()
await interaction.execute({ action: '4_double' })

assert.deepEqual(calls, [['home_cinema', 'ON']], 'button-4 double-click runs home_cinema ON')
console.log('Home cinema double-click binding passed')
