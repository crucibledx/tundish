import {afterEach, beforeEach, describe, expect, setSystemTime, test} from 'bun:test'

import worker from '../src/index'
import {FAKE_SECRETS, fakeCtx, fakeEnv, trackingCtx} from './support/env'
import {okFetch, stubFetch} from './support/fetch'
import {fakeGate} from './support/gate'
import {messagePayload, NOW_SECONDS, postEvent, slackRequest} from './support/slack'

function reserveRequest(
  body: unknown = {ws: 'forge'},
  authorization: string | null = `Bearer ${FAKE_SECRETS.BRIDGE_TOKEN}`,
) {
  const headers: Record<string, string> = {'Content-Type': 'application/json'}
  if (authorization !== null) headers.Authorization = authorization
  return new Request('https://bridge.test/reserve', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

let network: ReturnType<typeof stubFetch>
beforeEach(() => {
  setSystemTime(new Date(NOW_SECONDS * 1000))
  network = stubFetch(okFetch)
})
afterEach(() => {
  network.restore()
  setSystemTime()
})

describe('POST /reserve (AC-43)', () => {
  test('200 while the workstream has budget', async () => {
    const gate = fakeGate()
    const response = await worker.fetch(reserveRequest(), fakeEnv({}, {RELAY_GATE: gate.namespace}), fakeCtx)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ok: true})
    expect(gate.calls).toEqual([{ws: 'forge', nowMs: NOW_SECONDS * 1000}])
  })

  test('429 with retry_at once 50 are reserved, sharing the count with the bridge sends', async () => {
    const gate = fakeGate()
    const env = fakeEnv({}, {RELAY_GATE: gate.namespace})

    // One bridge send to forge takes one reservation from the same budget.
    const track = trackingCtx()
    await postEvent(await slackRequest(messagePayload({text: 'forge: hi'})), env, track.ctx)
    await track.drain()
    expect(gate.calls.filter((call) => call.ws === 'forge')).toHaveLength(1)

    for (let i = 0; i < 49; i++) {
      const response = await worker.fetch(reserveRequest(), env, fakeCtx)
      expect(response.status).toBe(200)
    }
    const refused = await worker.fetch(reserveRequest(), env, fakeCtx)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ok: false, retry_at: '2025-11-25T18:00:00.000Z'})
  })

  test('GET → 405', async () => {
    const response = await worker.fetch(new Request('https://bridge.test/reserve'), fakeEnv(), fakeCtx)
    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toBe('POST')
  })

  test.each([
    ['no Authorization header', null],
    ['the wrong token', 'Bearer fake-wrong-token-0123456789abcdef'],
  ])('%s → 401', async (_name, authorization) => {
    const gate = fakeGate()
    const response = await worker.fetch(
      reserveRequest(undefined, authorization),
      fakeEnv({}, {RELAY_GATE: gate.namespace}),
      fakeCtx,
    )
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ok: false, error: 'unauthorized'})
    expect(gate.calls).toHaveLength(0)
  })

  test.each([
    ['not JSON', 'fake-not-json-value'],
    ['no ws', {}],
    ['an unknown workstream', {ws: 'fake'}],
  ])('an invalid body (%s) → 400', async (_name, body) => {
    const response = await worker.fetch(reserveRequest(body), fakeEnv(), fakeCtx)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ok: false, error: 'invalid_body'})
  })

  test('an unconnected workstream → 400 not_connected', async () => {
    const response = await worker.fetch(reserveRequest({ws: 'ember'}), fakeEnv(), fakeCtx)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ok: false, error: 'not_connected'})
  })

  test('invalid config → 503', async () => {
    const response = await worker.fetch(reserveRequest(), fakeEnv({BRIDGE_TOKEN: 'too-short'}), fakeCtx)
    expect(response.status).toBe(503)
  })

  test('a gate outage → 503 gate_unavailable', async () => {
    const gate = fakeGate({reserve: true})
    const response = await worker.fetch(reserveRequest(), fakeEnv({}, {RELAY_GATE: gate.namespace}), fakeCtx)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'gate_unavailable'})
  })
})
