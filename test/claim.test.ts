import {describe, expect, test} from 'bun:test'

import worker from '../src/index'
import {FAKE_SECRETS, fakeCtx, fakeEnv} from './support/env'
import {fakeKv} from './support/kv'

const THREAD_TS = '1764092400.000100'
const THREAD_KEY = `thread:C000TEST:${THREAD_TS}`
const TTL_30_DAYS = 30 * 24 * 60 * 60

function claimRequest(
  body: unknown = {channel: 'C000TEST', thread_ts: THREAD_TS, ws: 'forge'},
  authorization: string | null = `Bearer ${FAKE_SECRETS.BRIDGE_TOKEN}`,
) {
  const headers: Record<string, string> = {'Content-Type': 'application/json'}
  if (authorization !== null) headers.Authorization = authorization
  return new Request('https://bridge.test/claim', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function postClaim(request: Request, kv = fakeKv(), overrides: Parameters<typeof fakeEnv>[0] = {}) {
  return worker.fetch(request, fakeEnv(overrides, {BRIDGE_KV: kv.kv}), fakeCtx)
}

describe('POST /claim (AC-26)', () => {
  test('a valid claim writes the thread map with a 30-day TTL and returns previous null', async () => {
    const kv = fakeKv()
    const response = await postClaim(claimRequest(), kv)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      channel: 'C000TEST',
      thread_ts: THREAD_TS,
      ws: 'forge',
      previous: null,
    })
    expect(kv.calls.put).toEqual([{key: THREAD_KEY, value: 'forge', options: {expirationTtl: TTL_30_DAYS}}])
  })

  test('the last claim wins and the response names the previous owner', async () => {
    const kv = fakeKv()
    expect((await postClaim(claimRequest(), kv)).status).toBe(200)
    const response = await postClaim(claimRequest({channel: 'C000TEST', thread_ts: THREAD_TS, ws: 'root'}), kv)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      channel: 'C000TEST',
      thread_ts: THREAD_TS,
      ws: 'root',
      previous: 'forge',
    })
    expect(kv.calls.put[1]).toMatchObject({key: THREAD_KEY, value: 'root'})
  })

  test('GET → 405', async () => {
    const response = await worker.fetch(new Request('https://bridge.test/claim'), fakeEnv(), fakeCtx)
    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toBe('POST')
  })

  describe('authorization', () => {
    const cases: [string, string | null][] = [
      ['no Authorization header', null],
      ['the wrong token', 'Bearer fake-wrong-token-0123456789abcdef'],
      ['a token with the right length and wrong content', 'Bearer fake-bridge-token-0123456789abcdee'],
      ['another scheme', 'Basic fake-bridge-token-0123456789abcdef'],
      ['an empty bearer', 'Bearer'],
    ]
    test.each(cases)('%s → 401 and nothing written', async (_name, authorization) => {
      const kv = fakeKv()
      const response = await postClaim(claimRequest(undefined, authorization), kv)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ok: false, error: 'unauthorized'})
      expect(kv.callCount()).toBe(0)
    })
  })

  describe('an invalid body → 400 invalid_body', () => {
    const cases: [string, unknown][] = [
      ['not JSON', 'fake-not-json-value'],
      ['a JSON array', []],
      ['no channel', {thread_ts: THREAD_TS, ws: 'forge'}],
      ['no thread_ts', {channel: 'C000TEST', ws: 'forge'}],
      ['no ws', {channel: 'C000TEST', thread_ts: THREAD_TS}],
      ['a thread_ts without the fraction', {channel: 'C000TEST', thread_ts: '1764092400', ws: 'forge'}],
      ['a malformed thread_ts', {channel: 'C000TEST', thread_ts: 'fake-ts', ws: 'forge'}],
      ['an unknown workstream', {channel: 'C000TEST', thread_ts: THREAD_TS, ws: 'fake'}],
      ['a non-string channel', {channel: 7, thread_ts: THREAD_TS, ws: 'forge'}],
    ]
    test.each(cases)('%s', async (_name, body) => {
      const kv = fakeKv()
      const response = await postClaim(claimRequest(body), kv)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ok: false, error: 'invalid_body'})
      expect(kv.callCount()).toBe(0)
    })
  })

  test('a channel not in CHANNEL_MAP → 400 unbridged_channel', async () => {
    const kv = fakeKv()
    const response = await postClaim(claimRequest({channel: 'C000TESTOTHER', thread_ts: THREAD_TS, ws: 'forge'}), kv)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ok: false, error: 'unbridged_channel'})
    expect(kv.callCount()).toBe(0)
  })

  test.each(['ember', 'other'] as const)('a workstream with no relay → 400 not_connected', async (ws) => {
    const kv = fakeKv()
    const response = await postClaim(claimRequest({channel: 'C000TEST', thread_ts: THREAD_TS, ws}), kv)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ok: false, error: 'not_connected'})
    expect(kv.callCount()).toBe(0)
  })

  test('invalid config → 503, before the token is even read', async () => {
    const kv = fakeKv()
    const response = await postClaim(claimRequest(), kv, {BRIDGE_TOKEN: 'too-short'})
    expect(response.status).toBe(503)
    expect(kv.callCount()).toBe(0)
  })

  test('a KV failure → 503 kv_unavailable', async () => {
    const kv = fakeKv({put: true})
    const response = await postClaim(claimRequest(), kv)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'kv_unavailable'})
  })
})
