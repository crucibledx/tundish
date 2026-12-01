import {Database} from 'bun:sqlite'
import {afterEach, beforeEach, describe, expect, type Mock, spyOn, test} from 'bun:test'

import {relayEnvelope} from '@domain/envelope'
import {PICKED_UP_REACTION, RELAY_ACCEPTED_REACTION} from '@domain/notices'
import type {RouteDecision} from '@domain/route'
import {DEFAULT_TIMING, deliver} from '@application/deliver'
import {ackCall, listCall, memoryInboxRows, noteAckCall, putCall, sqlInboxRows} from '@infrastructure/inbox-queue'
import {INBOX_TTL_SECONDS, inboxId, PICKUP_TTL_SECONDS, validInboxId} from '@infrastructure/inbox-store'
import {webApiClient} from '@infrastructure/slack-client'

import worker from '../src/index'
import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {FAKE_SECRETS, fakeCtx, fakeEnv, trackingCtx} from './support/env'
import {okFetch, slackCalls, stubFetch} from './support/fetch'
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
    ackCall(queue.rows, first, false, NOW_MS)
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
        ack: () => Promise.resolve({kind: 'cleared'} as const),
        noteAck: () => Promise.resolve(false),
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
        ack: () => Promise.resolve({kind: 'cleared'} as const),
        noteAck: () => Promise.resolve(false),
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

describe('the pickup reaction', () => {
  const TOP_TS = '1764092400.000300'
  const ACK_TS = '1764092401.000400'

  let logSpy: Mock<typeof console.log>
  let network: ReturnType<typeof stubFetch>
  beforeEach(() => {
    logSpy = spyOn(console, 'log').mockImplementation(() => {})
    network = stubFetch(okFetch)
  })
  afterEach(() => {
    network.restore()
    logSpy.mockRestore()
  })
  const logged = () => logSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
  const reactions = () => slackCalls(network.calls).filter((call) => call.method === 'reactions.add')

  /** A queued top-level entry whose instant ack was noted, as handle-slack-event leaves it. */
  const queued = (noted = true) => {
    const queue = fakeInboxQueue()
    const written = putCall(queue.rows, 'C000TEST', TOP_TS, JSON.stringify(envelope()), NOW_MS)
    if (noted) noteAckCall(queue.rows, 'C000TEST', TOP_TS, ACK_TS, NOW_MS)
    return {queue, written}
  }

  const ackAndDrain = async (queue: ReturnType<typeof fakeInboxQueue>, body: unknown) => {
    const track = trackingCtx()
    const response = await worker.fetch(
      new Request('https://bridge.test/inbox/ack', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`},
        body: JSON.stringify(body),
      }),
      fakeEnv({}, {INBOX_QUEUE: queue.namespace}),
      track.ctx,
    )
    await track.drain()
    return response
  }

  test('a picked-up ack reacts on the noted instant ack, never on the message, and posts no text', async () => {
    const {queue, written} = queued()
    expect((await ackAndDrain(queue, {id: written, picked_up: true})).status).toBe(200)
    expect(reactions()).toEqual([
      {
        method: 'reactions.add',
        url: 'https://slack.com/api/reactions.add',
        body: {channel: 'C000TEST', timestamp: ACK_TS, name: PICKED_UP_REACTION},
      },
    ])
    expect(slackCalls(network.calls).filter((call) => call.method === 'chat.postMessage')).toEqual([])
  })

  test('the reaction is distinct from the eyes a relay-accepted reply gets', () => {
    expect(PICKED_UP_REACTION).toBe('white_check_mark')
    expect(PICKED_UP_REACTION).not.toBe(RELAY_ACCEPTED_REACTION)
  })

  test('a pickup that lands before the instant ack is noted waits for it, then reacts exactly once', () => {
    const queue = fakeInboxQueue()
    const written = putCall(queue.rows, 'C000TEST', TOP_TS, JSON.stringify(envelope()), NOW_MS)
    expect(ackCall(queue.rows, written, true, NOW_MS)).toEqual({kind: 'waiting'})
    // The late note sees the waiting pickup: its caller reacts, and the message stays reacted.
    expect(noteAckCall(queue.rows, 'C000TEST', TOP_TS, ACK_TS, NOW_MS + 1_000)).toBe(true)
    expect(ackCall(queue.rows, written, true, NOW_MS + 2_000)).toEqual({kind: 'reacted'})
    expect(noteAckCall(queue.rows, 'C000TEST', TOP_TS, ACK_TS, NOW_MS + 3_000)).toBe(false)
  })

  test('chat.postMessage without a well-formed ts resolves to undefined, so nothing is noted', async () => {
    for (const answer of [{ok: true}, {ok: true, ts: 'x'}, {ok: true, ts: 42}]) {
      network.restore()
      network = stubFetch(() => Response.json(answer))
      expect(await webApiClient('xoxb-fake', globalThis.fetch).postMessage('C000TEST', 'hi', TOP_TS)).toBeUndefined()
    }
  })

  test('a plain ack (not a pickup) reacts nowhere and logs nothing', async () => {
    const {queue, written} = queued()
    expect((await ackAndDrain(queue, {id: written})).status).toBe(200)
    expect((await ackAndDrain(queue, {id: written, picked_up: false})).status).toBe(200)
    expect(reactions()).toEqual([])
    expect(logged()).toEqual([])
  })

  test('a hanging reactions.add never holds the ack response', async () => {
    network.restore()
    network = stubFetch((call) =>
      call.url.includes('slack.com/api/reactions.add') ? new Promise<Response>(() => {}) : okFetch(call),
    )
    const {queue, written} = queued()
    const response = await worker.fetch(
      new Request('https://bridge.test/inbox/ack', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`},
        body: JSON.stringify({id: written, picked_up: true}),
      }),
      fakeEnv({}, {INBOX_QUEUE: queue.namespace}),
      fakeCtx,
    )
    expect(response.status).toBe(200)
    expect(reactions()).toHaveLength(1)
  })

  test('a retried picked-up ack reacts once and logs no missing instant ack', async () => {
    const {queue, written} = queued()
    await ackAndDrain(queue, {id: written, picked_up: true})
    await ackAndDrain(queue, {id: written, picked_up: true})
    expect(reactions()).toHaveLength(1)
    expect(logged()).toEqual([])
  })

  test('no noted instant ack: skipped and logged, never a text fallback, still a 200', async () => {
    const {queue, written} = queued(false)
    expect((await ackAndDrain(queue, {id: written, picked_up: true})).status).toBe(200)
    expect(slackCalls(network.calls)).toEqual([])
    expect(logged()).toContainEqual({channel: 'C000TEST', ts: TOP_TS, outcome: 'ignored:no_instant_ack'})
  })

  test('a failed reactions.add is logged as failed and never fails the ack', async () => {
    network.restore()
    network = stubFetch((call) =>
      call.url.includes('slack.com/api/reactions.add')
        ? Response.json({ok: false, error: 'missing_scope'})
        : okFetch(call),
    )
    const {queue, written} = queued()
    const response = await ackAndDrain(queue, {id: written, picked_up: true})
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ok: true})
    expect(logged()).toContainEqual({channel: 'C000TEST', ts: TOP_TS, outcome: 'failed'})
  })

  test('a store failure on a picked-up ack → 500 delete_failed and no reaction', async () => {
    const response = await ackAndDrain(fakeInboxQueue({ack: true}), {id: id(NOW_MS), picked_up: true})
    expect(response.status).toBe(500)
    expect(reactions()).toEqual([])
  })

  test('a non-boolean picked_up → 400 invalid_body', async () => {
    const {queue, written} = queued()
    const response = await ackAndDrain(queue, {id: written, picked_up: 'yes'})
    expect(response.status).toBe(400)
    expect(reactions()).toEqual([])
  })

  test('noted instant acks outlive the entries, for a run retried after the usage limit, then expire', () => {
    const queue = fakeInboxQueue()
    const written = putCall(queue.rows, 'C000TEST', TOP_TS, JSON.stringify(envelope()), NOW_MS)
    noteAckCall(queue.rows, 'C000TEST', TOP_TS, ACK_TS, NOW_MS)
    // Six hours on, the entry is long gone but a retried run's picked-up ack still reacts.
    const sixHours = NOW_MS + 6 * 60 * 60 * 1000
    expect(listCall(queue.rows, undefined, sixHours)).toEqual([])
    expect(ackCall(queue.rows, written, true, sixHours)).toEqual({kind: 'react', ackTs: ACK_TS})

    const other = fakeInboxQueue()
    noteAckCall(other.rows, 'C000TEST', TOP_TS, ACK_TS, NOW_MS - PICKUP_TTL_SECONDS * 1000 - 1_000)
    // Any later put or list sweeps it.
    listCall(other.rows, undefined, NOW_MS)
    expect(ackCall(other.rows, id(NOW_MS, TOP_TS), true, NOW_MS)).toEqual({kind: 'waiting'})
  })
})

describe('the SQLite rows', () => {
  /** The Durable Object's SqlStorage over bun:sqlite: exec runs one statement and returns its rows. */
  const sqlStorage = () => {
    const db = new Database(':memory:')
    return {
      exec: (query: string, ...bindings: (string | number | null)[]) => {
        const rows = db.query(query).all(...bindings)
        return {toArray: () => rows}
      },
    } as unknown as SqlStorage
  }

  const bothRows = () =>
    [
      ['sqlite', sqlInboxRows(sqlStorage())],
      ['memory', memoryInboxRows()],
    ] as const

  test('pickup states behave like the in-memory rows: ack, waiting pickup, sweep', () => {
    for (const [, rows] of bothRows()) {
      const top = putCall(rows, 'C000TEST', TS, '{}', NOW_MS)
      // A plain ack leaves the note; the pickup reacts on it, once.
      expect(noteAckCall(rows, 'C000TEST', TS, '1764092401.000400', NOW_MS)).toBe(false)
      expect(ackCall(rows, top, false, NOW_MS)).toEqual({kind: 'cleared'})
      expect(ackCall(rows, top, true, NOW_MS)).toEqual({kind: 'react', ackTs: '1764092401.000400'})
      expect(ackCall(rows, top, true, NOW_MS)).toEqual({kind: 'reacted'})
      // A pickup before the note waits for it.
      const late = putCall(rows, 'C000TEST', '1764092400.000500', '{}', NOW_MS)
      expect(ackCall(rows, late, true, NOW_MS)).toEqual({kind: 'waiting'})
      expect(noteAckCall(rows, 'C000TEST', '1764092400.000500', '1764092401.000600', NOW_MS)).toBe(true)
      // Entries are swept after an hour, pickup states only after PICKUP_TTL_SECONDS.
      noteAckCall(rows, 'C000TEST', '1764092400.000700', '1764092401.000800', NOW_MS)
      noteAckCall(rows, 'C000TEST', '1764092400.000900', '1764092401.000950', NOW_MS)
      expect(listCall(rows, undefined, NOW_MS + INBOX_TTL_SECONDS * 1000 + 1_000)).toEqual([])
      expect(ackCall(rows, id(NOW_MS, '1764092400.000900'), true, NOW_MS)).toEqual({
        kind: 'react',
        ackTs: '1764092401.000950',
      })
      expect(listCall(rows, undefined, NOW_MS + PICKUP_TTL_SECONDS * 1000 + 1_000)).toEqual([])
      expect(ackCall(rows, id(NOW_MS, '1764092400.000700'), true, NOW_MS)).toEqual({kind: 'waiting'})
      // The high-water mark still bounds allocation after the sweep.
      expect(putCall(rows, 'C000TEST', TS, '{}', NOW_MS - 5_000) > late).toBe(true)
    }
  })

  test('one message reacts once across a pickup, its redelivery and a duplicate entry with a late note', () => {
    for (const [name, rows] of bothRows()) {
      const first = putCall(rows, 'C000TEST', TS, '{}', NOW_MS)
      expect(noteAckCall(rows, 'C000TEST', TS, '1764092401.000400', NOW_MS), name).toBe(false)
      expect(ackCall(rows, first, true, NOW_MS + 1_000), name).toEqual({kind: 'react', ackTs: '1764092401.000400'})
      // The runner redelivers and acks again; a Slack retry past a failed dedupe writes a second entry and
      // notes a second instant ack.
      expect(ackCall(rows, first, true, NOW_MS + 2_000), name).toEqual({kind: 'reacted'})
      const duplicate = putCall(rows, 'C000TEST', TS, '{}', NOW_MS + 3_000)
      expect(noteAckCall(rows, 'C000TEST', TS, '1764092402.000500', NOW_MS + 4_000), name).toBe(false)
      expect(ackCall(rows, duplicate, true, NOW_MS + 5_000), name).toEqual({kind: 'reacted'})
    }
  })

  test('a waiting pickup reacts once, however many acks and late notes follow', () => {
    for (const [name, rows] of bothRows()) {
      const first = putCall(rows, 'C000TEST', TS, '{}', NOW_MS)
      expect(ackCall(rows, first, true, NOW_MS), name).toEqual({kind: 'waiting'})
      expect(ackCall(rows, first, true, NOW_MS + 1_000), name).toEqual({kind: 'waiting'})
      expect(noteAckCall(rows, 'C000TEST', TS, '1764092401.000400', NOW_MS + 2_000), name).toBe(true)
      expect(noteAckCall(rows, 'C000TEST', TS, '1764092402.000500', NOW_MS + 3_000), name).toBe(false)
      expect(ackCall(rows, first, true, NOW_MS + 4_000), name).toEqual({kind: 'reacted'})
    }
  })
})
