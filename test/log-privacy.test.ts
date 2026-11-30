import {afterEach, beforeEach, describe, expect, type Mock, setSystemTime, spyOn, test} from 'bun:test'

import {FAKE_SECRETS, fakeEnv, trackingCtx} from './support/env'
import type {FetchCall} from './support/fetch'
import {okFetch, stubFetch} from './support/fetch'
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
})
