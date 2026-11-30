import {describe, expect, test} from 'bun:test'

import {validateConfig} from '@domain/config'
import {ledgerDayPrefixes, parseSince} from '@domain/ledger'
import {readLedger} from '@application/read-ledger'
import {kvLedgerReader} from '@infrastructure/message-store'

import worker from '../src/index'
import {FAKE_SECRETS, fakeCtx, fakeEnv} from './support/env'
import {fakeKv} from './support/kv'

const TOKEN = 'fake-bridge-token-0123456789abcdef'
const HOUR_MS = 60 * 60 * 1000

/** A Slack `ts` `offsetMs` from now, so the tests pass at any wall-clock time. */
const tsAt = (offsetMs: number, sequence = '000100') => `${Math.floor((Date.now() + offsetMs) / 1000)}.${sequence}`
const isoAt = (ts: string) => `${new Date(Number(ts.split('.')[0]) * 1000).toISOString().slice(0, 19)}Z`

type Line = Record<string, unknown>
const record = (ts: string, overrides: Line = {}): {key: string; metadata: Line} => {
  const time = isoAt(ts)
  return {
    key: `msg:${time.slice(0, 10)}:C000TEST:${ts}`,
    metadata: {
      at: time,
      event: 'route',
      id: `C000TEST:${ts}`,
      channel: 'C000TEST',
      ts,
      thread_ts: ts,
      user: 'U000TEST1',
      ws: 'root',
      ...overrides,
    },
  }
}

const seed = async (kv: KVNamespace, records: {key: string; metadata: Line}[]) => {
  for (const r of records) await kv.put(r.key, '', {metadata: r.metadata})
}

const ledger = (env: Parameters<typeof worker.fetch>[1], since: string | null, authorization = `Bearer ${TOKEN}`) => {
  const url =
    since === null ? 'https://bridge.test/ledger' : `https://bridge.test/ledger?since=${encodeURIComponent(since)}`
  return worker.fetch(new Request(url, {headers: {Authorization: authorization}}), env, fakeCtx)
}

describe('GET /ledger', () => {
  test('200 returns the lines with at >= since, sorted by at then id, route and reply, no ws-less records', async () => {
    const {kv} = fakeKv()
    const old = record(tsAt(-3 * HOUR_MS))
    const noWs = record(tsAt(-2 * HOUR_MS), {ws: undefined})
    const reply = record(tsAt(-90 * 60 * 1000), {event: 'reply', thread_ts: tsAt(-2 * HOUR_MS)})
    const sameSecondB = record(tsAt(-HOUR_MS, '000200'), {ws: 'forge'})
    const sameSecondA = record(tsAt(-HOUR_MS, '000100'), {ws: 'forge'})
    // A record carrying forbidden fields: the response must strip them.
    const noisy = record(tsAt(-45 * 60 * 1000), {text: 'fake message text', user_name: 'fake user name'})
    await seed(kv, [sameSecondB, old, noWs, reply, sameSecondA, noisy])
    // Older than the noWs record, so only the missing ws excludes it; old falls outside the window.
    const since = new Date(Date.now() - 150 * 60 * 1000).toISOString()

    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), since)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {entries: Line[]}
    expect(body.entries.map((e) => e.id)).toEqual([
      reply.metadata.id,
      sameSecondA.metadata.id,
      sameSecondB.metadata.id,
      noisy.metadata.id,
    ])
    expect(body.entries.map((e) => e.event)).toEqual(['reply', 'route', 'route', 'route'])
    // The line holds no message text and no user name, even when the stored record carried them.
    for (const entry of body.entries) {
      expect(Object.keys(entry).sort()).toEqual(['at', 'channel', 'event', 'id', 'thread_ts', 'ts', 'user', 'ws'])
      expect(entry).not.toHaveProperty('text')
      expect(entry).not.toHaveProperty('user_name')
    }
  })

  test('200 with an empty feed returns no entries', async () => {
    const {kv} = fakeKv()
    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), new Date(Date.now() - HOUR_MS).toISOString())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({entries: []})
  })

  test('a fractional since is accepted and compares by time, not lexically', async () => {
    const {kv} = fakeKv()
    const excluded = record(tsAt(-HOUR_MS))
    const included = record(tsAt(-HOUR_MS + 1000))
    await seed(kv, [excluded, included])
    // Half a second after the excluded record: same second in string form, later in time.
    const since = `${isoAt(excluded.metadata.ts as string).slice(0, 19)}.500Z`
    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), since)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {entries: Line[]}
    expect(body.entries.map((e) => e.id)).toEqual([included.metadata.id])
  })

  test('a sub-millisecond since still excludes a record at the same second', async () => {
    const {kv} = fakeKv()
    const excluded = record(tsAt(-HOUR_MS))
    const included = record(tsAt(-HOUR_MS + 1000))
    await seed(kv, [excluded, included])
    // One microsecond past the excluded record's second: Date would truncate it to the same millisecond.
    const since = `${isoAt(excluded.metadata.ts as string).slice(0, 19)}.000001Z`
    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), since)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {entries: Line[]}
    expect(body.entries.map((e) => e.id)).toEqual([included.metadata.id])
  })

  test('one list call within a day, pagination is followed', async () => {
    // Fixed clock, so the day boundary never moves under the test.
    const dayTs = (iso: string) => String(Date.parse(iso) / 1000) + '.000100'
    const {kv, calls} = fakeKv({}, 1)
    await seed(kv, [
      record(dayTs('2026-11-25T09:00:00Z')),
      record(dayTs('2026-11-25T10:00:00Z')),
      record(dayTs('2026-11-25T11:00:00Z')),
    ])
    const config = validateConfig(FAKE_SECRETS)
    const result = await readLedger(
      {authorization: `Bearer ${TOKEN}`, since: '2026-11-25T08:00:00Z'},
      {config, reader: kvLedgerReader(kv), now: () => new Date('2026-11-25T12:00:00Z')},
    )
    expect(result.status).toBe(200)
    if (result.status !== 200) return
    expect(result.body.entries).toHaveLength(3)
    const prefixes = calls.list.map((options) => (options as {prefix: string}).prefix)
    expect(new Set(prefixes).size).toBe(1)
    expect(calls.list.length).toBe(3)
  })

  test('401 without or with a wrong token', async () => {
    const env = fakeEnv({}, {BRIDGE_KV: fakeKv().kv})
    const since = new Date().toISOString()
    expect((await ledger(env, since, '')).status).toBe(401)
    expect((await ledger(env, since, `Bearer ${TOKEN}x`)).status).toBe(401)
    expect((await ledger(env, since, TOKEN)).status).toBe(401)
    // Same length as the token, so the comparison, not the length check, rejects them.
    expect((await ledger(env, since, `Bearer x${TOKEN.slice(1)}`)).status).toBe(401)
    expect((await ledger(env, since, `Bearer ${TOKEN.slice(0, -1)}x`)).status).toBe(401)
  })

  const badSince: [string, string][] = [
    ['missing', ''],
    ['not ISO 8601', 'fake-since-value'],
    ['a date without a time', '2026-11-25'],
    ['not UTC', new Date(Date.now() - HOUR_MS).toISOString().replace('Z', '+01:00')],
    ['in the future', new Date(Date.now() + HOUR_MS).toISOString()],
    ['older than 7 days', new Date(Date.now() - 8 * 24 * HOUR_MS).toISOString()],
  ]
  test.each(badSince)('400 when since is %s', async (_name, since) => {
    const url =
      since === '' ? 'https://bridge.test/ledger' : `https://bridge.test/ledger?since=${encodeURIComponent(since)}`
    const response = await worker.fetch(
      new Request(url, {headers: {Authorization: `Bearer ${TOKEN}`}}),
      fakeEnv({}, {BRIDGE_KV: fakeKv().kv}),
      fakeCtx,
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ok: false, error: 'invalid_since'})
  })

  test('405 for POST', async () => {
    const response = await worker.fetch(
      new Request('https://bridge.test/ledger?since=' + new Date().toISOString(), {method: 'POST'}),
      fakeEnv(),
      fakeCtx,
    )
    expect(response.status).toBe(405)
  })

  test('503 for invalid config', async () => {
    const response = await ledger(
      fakeEnv({BRIDGE_TOKEN: undefined}, {BRIDGE_KV: fakeKv().kv}),
      new Date().toISOString(),
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ok: false, error: 'BRIDGE_TOKEN is invalid'})
  })

  test('500 when the KV list fails, never a partial feed', async () => {
    const {kv} = fakeKv({list: true})
    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), new Date(Date.now() - HOUR_MS).toISOString())
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ok: false, error: 'list_failed'})
  })
})

describe('parseSince', () => {
  const now = new Date('2026-11-30T12:00:00Z')
  test('accepts exactly 7 days, rejects one millisecond beyond', () => {
    const result = parseSince('2026-11-23T12:00:00Z', now)
    expect(result.ok).toBe(true)
    expect(parseSince('2026-11-23T11:59:59.999Z', now)).toEqual({ok: false})
  })
  test('sub-millisecond fractions round the filter up and still count as future', () => {
    const exact = parseSince('2026-11-30T11:00:00.000001Z', now)
    expect(exact.ok).toBe(true)
    if (exact.ok) expect(exact.filterMs).toBe(new Date('2026-11-30T11:00:00.001Z').getTime())
    const whole = parseSince('2026-11-30T11:00:00.000Z', now)
    expect(whole.ok).toBe(true)
    if (whole.ok) expect(whole.filterMs).toBe(new Date('2026-11-30T11:00:00Z').getTime())
    // Within the current millisecond after truncation, but exactly after now.
    expect(parseSince('2026-11-30T12:00:00.000001Z', now)).toEqual({ok: false})
  })
})

describe('stored at validation', () => {
  // Each bad at is built from a record inside the requested window, so without validation the time filter would
  // still return it; the valid control proves only the bad record is skipped.
  test.each([
    ['malformed', (_base: string) => 'fake-at-value'],
    ['fractional', (base: string) => base.slice(0, 19) + '.123Z'],
    ['offset', (base: string) => base.slice(0, 19) + '+00:01'],
  ])('skips a record with a %s at', async (_name, corrupt) => {
    const {kv} = fakeKv()
    const bad = record(tsAt(-HOUR_MS))
    const control = record(tsAt(-30 * 60 * 1000))
    await seed(kv, [{...bad, metadata: {...bad.metadata, at: corrupt(bad.metadata.at as string)}}, control])
    const response = await ledger(fakeEnv({}, {BRIDGE_KV: kv}), new Date(Date.now() - 2 * HOUR_MS).toISOString())
    expect(response.status).toBe(200)
    const body = (await response.json()) as {entries: Line[]}
    expect(body.entries.map((e) => e.id)).toEqual([control.metadata.id])
  })
})

describe('ledgerDayPrefixes', () => {
  test('one prefix within a day, two across midnight, more across days', () => {
    expect(ledgerDayPrefixes(new Date('2026-11-30T10:00:00Z'), new Date('2026-11-30T12:00:00Z'))).toEqual([
      'msg:2026-11-30:',
    ])
    expect(ledgerDayPrefixes(new Date('2026-11-30T23:00:00Z'), new Date('2026-12-01T00:30:00Z'))).toEqual([
      'msg:2026-11-30:',
      'msg:2026-12-01:',
    ])
    expect(ledgerDayPrefixes(new Date('2026-11-28T10:00:00Z'), new Date('2026-11-30T12:00:00Z'))).toEqual([
      'msg:2026-11-28:',
      'msg:2026-11-29:',
      'msg:2026-11-30:',
    ])
  })
})
