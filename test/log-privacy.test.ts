import {afterEach, beforeEach, describe, expect, type Mock, setSystemTime, spyOn, test} from 'bun:test'

import {relayEnvelope} from '@domain/envelope'
import {retryPending} from '@application/retry-pending'
import {logDecision} from '@infrastructure/logging'

import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {FAKE_SECRETS, fakeEnv, trackingCtx} from './support/env'
import type {FetchCall} from './support/fetch'
import {okFetch, stubFetch} from './support/fetch'
import {fakeGate} from './support/gate'
import {fakeKv} from './support/kv'
import {messagePayload, NOW_SECONDS, postEvent, slackRequest} from './support/slack'

let logSpy: Mock<typeof console.log>
let track: ReturnType<typeof trackingCtx>
let network: ReturnType<typeof stubFetch>
beforeEach(() => {
  setSystemTime(new Date(NOW_SECONDS * 1000))
  logSpy = spyOn(console, 'log').mockImplementation(() => {})
  track = trackingCtx()
  network = stubFetch(okFetch)
})
afterEach(async () => {
  await track.drain()
  network.restore()
  setSystemTime()
  logSpy.mockRestore()
})

const logLines = () => logSpy.mock.calls.map(([line]) => String(line)).join('\n')

/** Values that must never appear in a log line: text, names, user ids, tokens, secrets, relay URLs (AC-34). */
const FORBIDDEN = [
  'fake message text',
  'Fake Display',
  'Fake Real',
  'U000TEST',
  'xoxb-fake',
  'fake-root-relay-secret',
  'fake-forge-relay-secret',
  'relay.test',
  FAKE_SECRETS.BRIDGE_TOKEN,
]

describe('log privacy (AC-34)', () => {
  test('a delivered message logs no text, names, ids, tokens, secrets or relay URLs', async () => {
    const kv = fakeKv()
    await postEvent(await slackRequest(messagePayload()), fakeEnv({}, {BRIDGE_KV: kv.kv}), track.ctx)
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a give-up and its alert log no forbidden values either', async () => {
    network.restore()
    network = stubFetch((call: FetchCall) =>
      call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 401}),
    )
    const kv = fakeKv()
    await postEvent(await slackRequest(messagePayload()), fakeEnv({}, {BRIDGE_KV: kv.kv}), track.ctx)
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a 429 pending and its retrying notice log no forbidden values', async () => {
    network.restore()
    network = stubFetch((call: FetchCall) =>
      call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 429}),
    )
    const kv = fakeKv()
    await postEvent(await slackRequest(messagePayload()), fakeEnv({}, {BRIDGE_KV: kv.kv}), track.ctx)
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a budget hold logs no forbidden values', async () => {
    const gate = fakeGate()
    const stub = gate.namespace.get(gate.namespace.idFromName('root')) as unknown as {
      reserve(nowMs: number): Promise<unknown>
    }
    for (let i = 0; i < 50; i++) await stub.reserve(NOW_SECONDS * 1000)
    const kv = fakeKv()
    await postEvent(
      await slackRequest(messagePayload()),
      fakeEnv({}, {BRIDGE_KV: kv.kv, RELAY_GATE: gate.namespace}),
      track.ctx,
    )
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a gate outage logs no forbidden values', async () => {
    const kv = fakeKv()
    await postEvent(
      await slackRequest(messagePayload()),
      fakeEnv({}, {BRIDGE_KV: kv.kv, RELAY_GATE: fakeGate({reserve: true}).namespace}),
      track.ctx,
    )
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a failing Slack ack logs no forbidden values', async () => {
    network.restore()
    network = stubFetch((call: FetchCall) => {
      if (call.url.includes('slack.com')) throw new TypeError('fake Slack outage')
      return new Response('{}', {status: 200})
    })
    const kv = fakeKv()
    await postEvent(await slackRequest(messagePayload()), fakeEnv({}, {BRIDGE_KV: kv.kv}), track.ctx)
    await track.drain()
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
  })

  test('a cron re-route and give-up logs no forbidden values', async () => {
    const fake = fakeDelivery({
      fetch: (call: FetchCall) =>
        call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 401}),
    })
    fake.deps.log = (decision) => logDecision(decision)
    const ember = relayEnvelope(message(), {ws: 'ember', kind: 'top'}, 'Fake Display')
    await fake.deps.pending.put(ember.channel, ember.ts, {
      envelope: ember,
      attempts: 0,
      not_before: new Date(NOW_MS - 60_000).toISOString(),
      deadline: new Date(NOW_MS + 3_600_000).toISOString(),
    })
    await retryPending(fake.deps)
    for (const value of FORBIDDEN) expect(logLines()).not.toContain(value)
    fake.restore()
  })
})
