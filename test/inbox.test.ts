import {describe, expect, test} from 'bun:test'

import {relayEnvelope} from '@domain/envelope'
import type {RouteDecision} from '@domain/route'
import {deliver} from '@application/deliver'
import {
  INBOX_LATEST_KEY,
  INBOX_PREFIX,
  INBOX_TTL_SECONDS,
  inboxId,
  kvInboxStore,
  validInboxId,
} from '@infrastructure/inbox-store'

import worker from '../src/index'
import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {FAKE_SECRETS, fakeCtx, fakeEnv} from './support/env'
import {fakeKv} from './support/kv'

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
    const env = fakeEnv({}, {BRIDGE_KV: fakeKv().kv})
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

  test('entries come oldest first, since filters strictly, and the write carries the 1-hour TTL', async () => {
    const kv = fakeKv()
    const store = kvInboxStore(kv.kv)
    const [id1, id2, id3] = [id(NOW_MS), id(NOW_MS + 1_000), id(NOW_MS + 2_000, '1764092400.000200')]
    // Inserted out of order on purpose: the read order must be the id order, not the write order.
    await store.put(id2, envelope('second'))
    await store.put(id1, envelope('first'))
    await store.put(id3, envelope('third'))
    const env = fakeEnv({}, {BRIDGE_KV: kv.kv})

    type Page = {entries: {id: string; envelope: {text: string}}[]}
    const all = (await (await get(env, null)).json()) as Page
    expect(all.entries.map((entry) => entry.id)).toEqual([id1, id2, id3])
    expect(all.entries[0]?.envelope.text).toBe('first')

    const after = (await (await get(env, id1)).json()) as Page
    expect(after.entries.map((entry) => entry.id)).toEqual([id2, id3])

    // Caught up at id3: the latest pointer answers without a KV list (the free plan caps lists at 1,000/day).
    const listsBefore = kv.calls.list.length
    const none = (await (await get(env, id3)).json()) as Page
    expect(none.entries).toEqual([])
    expect(kv.calls.list).toHaveLength(listsBefore)

    // Pointer first, then the entry: a failed pointer write can never strand a written entry.
    expect(kv.calls.put.map((put) => put.key)).toEqual([
      INBOX_LATEST_KEY,
      INBOX_PREFIX + id2,
      INBOX_LATEST_KEY,
      INBOX_PREFIX + id1,
      INBOX_LATEST_KEY,
      INBOX_PREFIX + id3,
    ])
    expect(kv.calls.put.every((put) => put.options?.expirationTtl === INBOX_TTL_SECONDS)).toBe(true)
  })

  test('the inbox id grammar accepts every timestamp shape the Slack schema accepts', () => {
    for (const ts of ['1.5', '1764092400.000100', '9999999999.999999999', '42.1']) {
      expect(validInboxId(inboxId(NOW_MS, 'C000TEST', ts))).toBe(true)
    }
    for (const bad of ['1764092400.000100', 'not-an-id', `${NOW_MS}:C000TEST:1764092400.000100:extra`]) {
      expect(validInboxId(bad)).toBe(false)
    }
  })

  test('a failed pointer write strands nothing: no entry is written at all', async () => {
    const kv = fakeKv()
    const failingPointer = {
      ...kv.kv,
      put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
        if (key === INBOX_LATEST_KEY) throw new Error('fake KV put failure')
        return kv.kv.put(key, value, options)
      },
    } as KVNamespace
    const store = kvInboxStore(failingPointer)
    await expect(store.put(id(NOW_MS), envelope())).rejects.toThrow('fake KV put failure')
    expect(await kv.kv.get(INBOX_PREFIX + id(NOW_MS))).toBeNull()
    expect(await kv.kv.get(INBOX_LATEST_KEY)).toBeNull()
  })

  test('a failed entry write leaves only the pointer: the next behind poll pays a list and stays correct', async () => {
    const kv = fakeKv()
    const failingEntry = {
      ...kv.kv,
      put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
        if (key !== INBOX_LATEST_KEY) throw new Error('fake KV put failure')
        return kv.kv.put(key, value, options)
      },
    } as KVNamespace
    await expect(kvInboxStore(failingEntry).put(id(NOW_MS), envelope())).rejects.toThrow('fake KV put failure')
    expect(await kv.kv.get(INBOX_LATEST_KEY)).toBe(id(NOW_MS))

    // A poller behind the pointer takes the list path (its cost), and the missing entry is simply absent.
    const env = fakeEnv({}, {BRIDGE_KV: kv.kv})
    const response = await get(env, id(NOW_MS - 1_000))
    expect(response.status).toBe(200)
    expect(((await response.json()) as {entries: unknown[]}).entries).toEqual([])
    expect(kv.calls.list).toHaveLength(1)
  })

  test('a KV list failure → 500 list_failed, never a partial batch', async () => {
    const kv = fakeKv({list: true})
    const response = await get(fakeEnv({}, {BRIDGE_KV: kv.kv}), null)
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
    const kv = fakeKv()
    const store = kvInboxStore(kv.kv)
    await store.put(id(NOW_MS), envelope())
    const env = fakeEnv({}, {BRIDGE_KV: kv.kv})

    expect((await ack(env, {id: id(NOW_MS)})).status).toBe(200)
    expect(kv.calls.delete).toEqual([INBOX_PREFIX + id(NOW_MS)])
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

  test('a KV delete failure → 500 delete_failed, so the runner retries the ack', async () => {
    const kv = fakeKv()
    const failing = {...kv.kv, delete: () => Promise.reject(new Error('fake KV delete failure'))}
    const response = await ack(fakeEnv({}, {BRIDGE_KV: failing as never}), {id: id(NOW_MS)})
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ok: false, error: 'delete_failed'})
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
        put: () => Promise.reject(new Error('fake KV put failure')),
        latest: () => Promise.resolve(null),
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
})
