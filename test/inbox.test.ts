import {describe, expect, test} from 'bun:test'

import {relayEnvelope} from '@domain/envelope'
import type {RouteDecision} from '@domain/route'
import {DEFAULT_TIMING, deliver} from '@application/deliver'
import {ackCall, listCall, putCall} from '@infrastructure/inbox-queue'
import {INBOX_TTL_SECONDS, inboxId, validInboxId} from '@infrastructure/inbox-store'

import worker from '../src/index'
import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {FAKE_SECRETS, fakeCtx, fakeEnv} from './support/env'
import {fakeInboxQueue} from './support/inbox'

const TOKEN = FAKE_SECRETS.BRIDGE_TOKEN
const TS = '1764092400.000100'
const FORGE_TOP: RouteDecision = {ws: 'forge', kind: 'top', via: 'prefix'}

const envelope = (text = 'fake message text') =>
  relayEnvelope(message({text}), {ws: 'forge', kind: 'top'}, 'Fake Display')
const id = (ms: number, ts = TS) => inboxId(ms, 'C000TEST', ts)

const get = (env: Parameters<typeof worker.fetch>[1], since: string | null, authorization = `Bearer ${TOKEN}`) => {
  const url =
    since === null ? 'https://bridge.test/inbox' : `https://bridge.test/inbox?since=${encodeURIComponent(since)}`
  return worker.fetch(new Request(url, {headers: {Authorization: authorization}}), env, fakeCtx)
}

const ack = (env: Parameters<typeof worker.fetch>[1], body: unknown, authorization = `Bearer ${TOKEN}`) =>
  worker.fetch(
    new Request('https://bridge.test/inbox/ack', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: authorization},
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
    fakeCtx,
  )

describe('/inbox', () => {
  test('no or wrong token → 401, on both routes', async () => {
    const env = fakeEnv()
    expect((await get(env, null, 'Bearer wrong')).status).toBe(401)
    expect((await get(env, null)).status).toBe(200) // control: the right token passes
    expect((await ack(env, {id: id(NOW_MS)}, 'Bearer wrong')).status).toBe(401)
    expect((await get(env, null, '')).status).toBe(401)
  })

  test('a malformed since → 400 invalid_since; a missing since means from the start', async () => {
    const env = fakeEnv()
    for (const bad of ['abc', '123:C000TEST:1', `${NOW_MS}:C000TEST:not-a-ts`, '../../etc']) {
      const response = await get(env, bad)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ok: false, error: 'invalid_since'})
    }
  })

  test('invalid config → 503, before the token is even read', async () => {
    const env = fakeEnv({CHANNEL_MAP: 'not json'})
    expect((await get(env, null)).status).toBe(503)
    expect((await ack(env, {id: id(NOW_MS)})).status).toBe(503)
  })

  test('entries come oldest first and since filters strictly', async () => {
    const queue = fakeInboxQueue()
    // Written with interleaved caller clocks on purpose: the object allocates each id, so the id
    // order is the insertion order even when a slower request's clock is behind.
    const id1 = putCall(queue.rows, 'C000TEST', TS, JSON.stringify(envelope('first')), NOW_MS + 2_000)
    const id2 = putCall(queue.rows, 'C000TEST', TS, JSON.stringify(envelope('second')), NOW_MS)
    const id3 = putCall(queue.rows, 'C000TEST', '1764092400.000200', JSON.stringify(envelope('third')), NOW_MS + 1_000)
    expect(id1 < id2 && id2 < id3).toBe(true)
    const env = fakeEnv({}, {INBOX_QUEUE: queue.namespace})

    type Page = {entries: {id: string; envelope: {text: string}}[]}
    const all = (await (await get(env, null)).json()) as Page
    expect(all.entries.map((entry) => entry.id)).toEqual([id1, id2, id3])
    expect(all.entries[0]?.envelope.text).toBe('first')

    const after = (await (await get(env, id1)).json()) as Page
    expect(after.entries.map((entry) => entry.id)).toEqual([id2, id3])

    const none = (await (await get(env, id3)).json()) as Page
    expect(none.entries).toEqual([])
  })

  test('entries older than an hour are swept', async () => {
    const queue = fakeInboxQueue()
    putCall(queue.rows, 'C000TEST', TS, JSON.stringify(envelope('stale')), NOW_MS - INBOX_TTL_SECONDS * 1000 - 1_000)
    putCall(queue.rows, 'C000TEST', '1764092400.000200', JSON.stringify(envelope('fresh')), NOW_MS)
    const env = fakeEnv({}, {INBOX_QUEUE: queue.namespace})

    const all = (await (await get(env, null)).json()) as {entries: {id: string; envelope: {text: string}}[]}
    expect(all.entries).toHaveLength(1)
    expect(all.entries[0]?.envelope.text).toBe('fresh')
  })

  test('the allocation high-water mark survives acks and sweeps', () => {
    const queue = fakeInboxQueue()
    const first = putCall(queue.rows, 'C000TEST', TS, '{}', NOW_MS)
    ackCall(queue.rows, first)
    // The largest id is gone from the entries, yet a slower request's clock must not reuse it:
    // the runner's cursor is already at first.
    const second = putCall(queue.rows, 'C000TEST', TS, '{}', NOW_MS - 60_000)
    expect(second > first).toBe(true)
  })

  test('the allocation high-water mark survives the expiry sweep', () => {
    const queue = fakeInboxQueue()
    const first = putCall(queue.rows, 'C000TEST', TS, '{}', NOW_MS)
    // The largest (only) entry expires; the list that sweeps it leaves the store empty.
    expect(listCall(queue.rows, undefined, NOW_MS + INBOX_TTL_SECONDS * 1000 + 1_000)).toEqual([])
    // Allocating with a clock below the swept id must still beat it: the runner's cursor is there.
    const after = putCall(queue.rows, 'C000TEST', TS, '{}', NOW_MS - 5_000)
    expect(after > first).toBe(true)
  })

  test('a store failure → 500 list_failed, never a partial batch', async () => {
    const response = await get(fakeEnv({}, {INBOX_QUEUE: fakeInboxQueue({list: true}).namespace}), null)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ok: false, error: 'list_failed'})
  })

  test('POST /inbox → 405; GET /inbox/ack → 405', async () => {
    const env = fakeEnv()
    expect((await worker.fetch(new Request('https://bridge.test/inbox', {method: 'POST'}), env, fakeCtx)).status).toBe(
      405,
    )
    expect((await worker.fetch(new Request('https://bridge.test/inbox/ack'), env, fakeCtx)).status).toBe(405)
  })

  test('ack deletes the entry; an unknown or expired id is still a 200', async () => {
    const queue = fakeInboxQueue()
    const written = putCall(queue.rows, 'C000TEST', TS, JSON.stringify(envelope()), NOW_MS)
    const env = fakeEnv({}, {INBOX_QUEUE: queue.namespace})

    expect((await ack(env, {id: written})).status).toBe(200)
    const rest = (await (await get(env, null)).json()) as {entries: unknown[]}
    expect(rest.entries).toEqual([])
    expect((await ack(env, {id: id(NOW_MS)})).status).toBe(200)
  })

  test('ack with an invalid body → 400 invalid_body', async () => {
    const env = fakeEnv()
    for (const bad of ['not json', {}, {id: 'nope'}, {id: 42}]) {
      const response = await ack(env, bad as never)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ok: false, error: 'invalid_body'})
    }
  })

  test('a store failure on ack → 500 delete_failed, so the runner retries the ack', async () => {
    const response = await ack(fakeEnv({}, {INBOX_QUEUE: fakeInboxQueue({ack: true}).namespace}), {id: id(NOW_MS)})
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ok: false, error: 'delete_failed'})
  })

  test('the inbox id grammar accepts every timestamp shape the Slack schema accepts', () => {
    for (const ts of ['1.5', '1764092400.000100', '9999999999.999999999', '42.1']) {
      expect(validInboxId(inboxId(NOW_MS, 'C000TEST', ts))).toBe(true)
    }
    for (const bad of ['1764092400.000100', 'not-an-id', `${NOW_MS}:C000TEST:1764092400.000100:extra`]) {
      expect(validInboxId(bad)).toBe(false)
    }
  })
})

describe('the delivery tap', () => {
  test('deliver writes one inbox entry per routed message, keyed by arrival, with the built envelope', async () => {
    const fake = fakeDelivery()
    try {
      await deliver(fake.deps, message({text: 'forge: hi'}), FORGE_TOP)
      expect(fake.inbox).toHaveLength(1)
      expect(fake.inbox[0]?.id).toBe(id(NOW_MS))
      expect(fake.inbox[0]?.envelope).toMatchObject({ws: 'forge', kind: 'top', text: 'forge: hi'})
    } finally {
      fake.restore()
    }
  })

  test('a failed inbox write is logged as kv_limit and never affects delivery', async () => {
    const fake = fakeDelivery()
    try {
      fake.deps.inbox = {
        put: () => Promise.reject(new Error('fake inbox failure')),
        list: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
      }
      expect(await deliver(fake.deps, message(), FORGE_TOP)).toBe('delivered')
      expect(fake.logs.filter((line) => line.outcome === 'kv_limit')).toHaveLength(1)
      expect(fake.logs.filter((line) => line.outcome === 'delivered')).toHaveLength(1)
    } finally {
      fake.restore()
    }
  })

  test('a stalled inbox write cannot delay delivery: the tap has its own small budget', async () => {
    const fake = fakeDelivery()
    try {
      fake.deps.inbox = {
        put: () => new Promise(() => {}),
        list: () => Promise.resolve([]),
        delete: () => Promise.resolve(),
      }
      // A deliver that returns while the store never settles proves the relay never waited on it;
      // the short test budget stands in for the 2 s default.
      expect(await deliver(fake.deps, message(), FORGE_TOP, undefined, {...DEFAULT_TIMING, inboxTapBudgetMs: 50})).toBe(
        'delivered',
      )
      expect(fake.logs.filter((line) => line.outcome === 'kv_limit')).toHaveLength(1)
    } finally {
      fake.restore()
    }
  })
})
