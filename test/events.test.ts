import {afterEach, beforeEach, describe, expect, type Mock, setSystemTime, spyOn, test} from 'bun:test'

import {ackCall, listCall} from '@infrastructure/inbox-queue'
import {inboxId} from '@infrastructure/inbox-store'

import worker from '../src/index'
import {clearUserNameCache} from '../src/infrastructure/slack-client'
import {FAKE_SECRETS, fakeCtx, fakeEnv, trackingCtx} from './support/env'
import {okFetch, POSTED_TS, relayPosts, slackCalls, stubFetch} from './support/fetch'
import {fakeInboxQueue} from './support/inbox'
import {fakeKv} from './support/kv'
import {messagePayload, NOW_SECONDS, postEvent, slackRequest} from './support/slack'

const MAX_BYTES = 256 * 1024
const TS = '1764092400.000100'
const FIELDS = {event_id: 'Ev000TEST', channel: 'C000TEST', ts: TS}
const DELIVERED = {...FIELDS, outcome: 'delivered', ws: 'root', via: 'channel', status: 200}

let logSpy: Mock<typeof console.log>
let track: ReturnType<typeof trackingCtx>
let network: ReturnType<typeof stubFetch>
beforeEach(() => {
  setSystemTime(new Date(NOW_SECONDS * 1000))
  logSpy = spyOn(console, 'log').mockImplementation(() => {})
  track = trackingCtx()
  network = stubFetch(okFetch)
  clearUserNameCache()
})
afterEach(async () => {
  await track.drain()
  network.restore()
  setSystemTime()
  logSpy.mockRestore()
})

const logLines = () => logSpy.mock.calls.map(([line]) => String(line))
const logged = () => logLines().map((line) => JSON.parse(line) as Record<string, unknown>)

async function send(body: string, kv = fakeKv(), overrides: Parameters<typeof fakeEnv>[0] = {}) {
  const response = await postEvent(await slackRequest(body), fakeEnv(overrides, {BRIDGE_KV: kv.kv}), track.ctx)
  // Drain the waitUntil delivery so log and KV assertions see the final state.
  await track.drain()
  return response
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
        controller.enqueue(bytes.slice(offset, offset + 64 * 1024))
      }
      controller.close()
    },
  })
}

/** A valid message payload padded with trailing whitespace, which JSON allows, to exactly `bytes` bytes. */
const paddedPayload = (bytes: number) => messagePayload().padEnd(bytes, ' ')

describe('POST /slack/events', () => {
  test('url_verification with a valid signature returns the challenge (AC-10)', async () => {
    const kv = fakeKv()
    const body = JSON.stringify({type: 'url_verification', token: 'fake-token', challenge: 'fake-challenge-value'})
    const response = await send(body, kv)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({challenge: 'fake-challenge-value'})
    expect(kv.callCount()).toBe(0)
  })

  test('other methods → 405', async () => {
    const response = await postEvent(new Request('https://bridge.test/slack/events'), fakeEnv())
    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toBe('POST')
  })

  describe('size cap (AC-12)', () => {
    test('a body of exactly 256 KB is accepted', async () => {
      const kv = fakeKv()
      const response = await send(paddedPayload(MAX_BYTES), kv)
      expect(response.status).toBe(200)
      expect(kv.calls.put).toHaveLength(2)
    })

    test('a signed body one byte over 256 KB → 413', async () => {
      const kv = fakeKv()
      const response = await send(paddedPayload(MAX_BYTES + 1), kv)
      expect(response.status).toBe(413)
      expect(await response.json()).toEqual({ok: false, error: 'payload_too_large'})
      expect(kv.callCount()).toBe(0)
    })

    const streamed: [string, Record<string, string>][] = [
      ['missing', {}],
      ['understated', {'Content-Length': '100'}],
    ]
    test.each(streamed)('a streamed body over 256 KB with Content-Length %s → 413', async (_name, headers) => {
      const kv = fakeKv()
      const body = paddedPayload(MAX_BYTES * 2)
      const signed = await slackRequest(body)
      const request = new Request(signed.url, {
        method: 'POST',
        headers: {...Object.fromEntries(signed.headers), ...headers},
        body: streamOf(body),
      })
      expect(request.headers.get('Content-Length')).toBe(headers['Content-Length'] ?? null)

      const response = await postEvent(request, fakeEnv({}, {BRIDGE_KV: kv.kv}))
      expect(response.status).toBe(413)
      expect(kv.callCount()).toBe(0)
    })
  })

  describe('filter (AC-13, AC-14)', () => {
    const ignored: [string, Record<string, unknown>, string][] = [
      ['bot_id set', {bot_id: 'B000TEST'}, 'bot'],
      ['no user', {user: undefined}, 'bot'],
      ["the bridge's own bot user", {user: 'U000TESTBOT'}, 'bot'],
      ['subtype channel_join', {subtype: 'channel_join'}, 'subtype'],
      ['subtype channel_topic', {subtype: 'channel_topic'}, 'subtype'],
      ['subtype me_message', {subtype: 'me_message'}, 'subtype'],
      // Edits and deletes carry no top-level user, so the bot check, which comes first, drops them.
      [
        'an edit as Slack sends it',
        {subtype: 'message_changed', user: undefined, message: {user: 'U000TEST', text: 'fake edited text'}},
        'bot',
      ],
      ['a delete as Slack sends it', {subtype: 'message_deleted', user: undefined, deleted_ts: TS}, 'bot'],
      ['a channel not in CHANNEL_MAP', {channel: 'C000TESTOTHER'}, 'channel'],
      ['an external user', {user_team: 'T000TESTOTHER'}, 'external'],
    ]
    test.each(ignored)('%s → 200, ignored, nothing written', async (_name, event, reason) => {
      const kv = fakeKv()
      const response = await send(messagePayload(event), kv)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ok: true})
      expect(kv.callCount()).toBe(0)
      const channel = typeof event.channel === 'string' ? event.channel : FIELDS.channel
      expect(logged()).toEqual([{...FIELDS, channel, outcome: `ignored:${reason}`}])
    })

    // A top-level message costs a second write: it claims its own thread (AC-18, AC-24).
    const accepted: [string, Record<string, unknown>, number][] = [
      ['subtype file_share', {subtype: 'file_share'}, 2],
      ['subtype thread_broadcast', {subtype: 'thread_broadcast', thread_ts: '1764092000.000100'}, 1],
      ['a user from the same team', {user_team: 'T000TEST'}, 2],
      ['a second mapped channel', {channel: 'C000TEST2'}, 2],
    ]
    test.each(accepted)('%s is recorded', async (_name, event, writes) => {
      const kv = fakeKv()
      expect((await send(messagePayload(event), kv)).status).toBe(200)
      expect(kv.calls.put).toHaveLength(writes)
      expect(kv.calls.put[0]?.key.startsWith('msg:')).toBe(true)
      expect(logged().map((line) => line.outcome)).toEqual(['recorded', 'delivered'])
    })
  })

  describe('dedupe (AC-15)', () => {
    test('the same signed event sent twice produces one record', async () => {
      const kv = fakeKv()
      const env = fakeEnv({}, {BRIDGE_KV: kv.kv})
      const body = messagePayload()
      const first = await slackRequest(body)
      const retry = new Request(first.url, {method: 'POST', headers: first.headers, body})

      expect((await postEvent(first, env, track.ctx)).status).toBe(200)
      expect((await postEvent(retry, env, track.ctx)).status).toBe(200)
      await track.drain()
      expect(kv.calls.put).toHaveLength(2)
      expect(logged()).toEqual([
        {...FIELDS, outcome: 'recorded', ws: 'root', via: 'channel'},
        DELIVERED,
        {...FIELDS, outcome: 'ignored:duplicate'},
      ])
      // From #6, the retried event is not delivered twice (AC-15).
      expect(relayPosts(network.calls)).toHaveLength(1)
    })

    test('a redelivery with a new event_id finds the same record', async () => {
      const kv = fakeKv()
      await send(messagePayload(), kv)
      await send(messagePayload({}, {event_id: 'Ev000TEST2'}), kv)
      expect(kv.calls.put).toHaveLength(2)
    })
  })

  describe('config and payload (AC-16)', () => {
    test('invalid config → 200 and config_invalid, before any KV call', async () => {
      const kv = fakeKv()
      const response = await send(messagePayload(), kv, {CHANNEL_MAP: 'fake-not-json-value'})
      expect(response.status).toBe(200)
      expect(kv.callCount()).toBe(0)
      expect(logged()).toEqual([{outcome: 'config_invalid'}])
    })

    const bad: [string, string][] = [
      ['a body that is not JSON', 'fake-not-json-value'],
      ['a JSON array', '[]'],
      ['url_verification without a challenge', JSON.stringify({type: 'url_verification'})],
      ['an event_callback without event_id', messagePayload({}, {event_id: undefined})],
      ['an event_callback without team_id', messagePayload({}, {team_id: undefined})],
      ['a message without ts', messagePayload({ts: undefined})],
      ['a message with a malformed ts', messagePayload({ts: 'fake-ts'})],
      ['a message with a ts past the year 9999', messagePayload({ts: '999999999999.000100'})],
      ['a message without channel', messagePayload({channel: undefined})],
      ['a message with a malformed thread_ts', messagePayload({thread_ts: 17640924})],
    ]
    test.each(bad)('%s → 200 and bad_payload', async (_name, body) => {
      const kv = fakeKv()
      expect((await send(body, kv)).status).toBe(200)
      expect(kv.callCount()).toBe(0)
      expect(logged()).toEqual([{outcome: 'bad_payload'}])
    })

    test('an event_callback whose event is not a message → 200, nothing written', async () => {
      const kv = fakeKv()
      const body = messagePayload({type: 'reaction_added', channel: undefined, ts: undefined})
      expect((await send(body, kv)).status).toBe(200)
      expect(kv.callCount()).toBe(0)
      expect(logged()).toEqual([{event_id: 'Ev000TEST', outcome: 'ignored:event'}])
    })

    test('a payload type other than event_callback → 200, nothing written', async () => {
      const kv = fakeKv()
      const body = JSON.stringify({type: 'app_rate_limited', team_id: 'T000TEST', minute_rate_limited: 1})
      expect((await send(body, kv)).status).toBe(200)
      expect(kv.callCount()).toBe(0)
      expect(logged()).toEqual([{outcome: 'ignored:event'}])
    })
  })

  describe('KV failures (AC-17)', () => {
    test('a failing write is logged as kv_limit and the request still returns 200', async () => {
      const kv = fakeKv({put: true})
      expect((await send(messagePayload(), kv)).status).toBe(200)
      // Both writes are attempted: the record and, for a top-level message, its independent thread claim.
      expect(kv.calls.put).toHaveLength(2)
      expect(logged()).toEqual([{...FIELDS, outcome: 'kv_limit'}, {...FIELDS, outcome: 'kv_limit'}, DELIVERED])
    })

    test('a failing record write still claims the thread of a top-level message (AC-24)', async () => {
      const kv = fakeKv()
      const failingRecordWrites = {
        ...kv.kv,
        put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
          if (key.startsWith('msg:')) throw new Error('fake KV put failure')
          return kv.kv.put(key, value, options)
        },
      } as KVNamespace
      expect((await send(messagePayload(), {...kv, kv: failingRecordWrites})).status).toBe(200)
      expect(kv.calls.put).toEqual([
        {key: `thread:C000TEST:${TS}`, value: 'root', options: {expirationTtl: 30 * 24 * 60 * 60}},
      ])
      expect(logged()).toEqual([{...FIELDS, outcome: 'kv_limit'}, DELIVERED])
    })

    test('a failing dedupe read is logged as kv_limit and the message is still recorded', async () => {
      const kv = fakeKv({get: true})
      expect((await send(messagePayload(), kv)).status).toBe(200)
      expect(kv.calls.put).toHaveLength(2)
      expect(logged()).toEqual([
        {...FIELDS, outcome: 'kv_limit'},
        {...FIELDS, outcome: 'recorded', ws: 'root', via: 'channel'},
        DELIVERED,
      ])
    })
  })

  describe('message record (AC-18)', () => {
    test('a top-level message writes its msg:<UTC date>:<channel>:<ts> record with the ledger line', async () => {
      const kv = fakeKv()
      expect((await send(messagePayload(), kv)).status).toBe(200)

      const key = `msg:2025-11-25:C000TEST:${TS}`
      expect(kv.calls.get).toEqual([key])
      expect(kv.calls.put).toEqual([
        {
          key,
          value: '',
          options: {
            expirationTtl: 35 * 24 * 60 * 60,
            metadata: {
              at: '2025-11-25T17:40:00Z',
              event: 'route',
              id: `C000TEST:${TS}`,
              ws: 'root',
              via: 'channel',
              channel: 'C000TEST',
              ts: TS,
              thread_ts: TS,
              user: 'U000TEST',
            },
          },
        },
        {key: `thread:C000TEST:${TS}`, value: 'root', options: {expirationTtl: 30 * 24 * 60 * 60}},
      ])
    })

    const replies: [string, Record<string, unknown>][] = [
      ['a thread reply', {ts: '1764092400.000200', thread_ts: '1764092000.000100'}],
      ['a thread_broadcast', {ts: '1764092400.000200', thread_ts: '1764092000.000100', subtype: 'thread_broadcast'}],
    ]
    test.each(replies)('%s is a reply line with the thread root', async (_name, event) => {
      const kv = fakeKv()
      await send(messagePayload(event), kv)
      expect(kv.calls.put[0]?.key).toBe('msg:2025-11-25:C000TEST:1764092400.000200')
      expect(kv.calls.put[0]?.options?.metadata).toMatchObject({
        event: 'reply',
        ws: 'root',
        via: 'channel',
        thread_ts: '1764092000.000100',
      })
    })

    test('a parent message whose thread_ts equals its ts is top-level', async () => {
      const kv = fakeKv()
      await send(messagePayload({thread_ts: TS}), kv)
      expect(kv.calls.put[0]?.options?.metadata).toMatchObject({event: 'route', thread_ts: TS})
    })

    test('the date and time are the UTC time of ts, to the second', async () => {
      const kv = fakeKv()
      await send(messagePayload({ts: '1764028799.999999'}), kv)
      expect(kv.calls.put[0]?.key).toBe('msg:2025-11-24:C000TEST:1764028799.999999')
      expect(kv.calls.put[0]?.options?.metadata).toMatchObject({at: '2025-11-24T23:59:59Z'})
    })

    test('the record and the logs carry no message text or user name, and logs no user id', async () => {
      const kv = fakeKv()
      await send(messagePayload({user_profile: {real_name: 'fake-user-name'}}), kv)
      const metadata = JSON.stringify(kv.calls.put[0]?.options?.metadata)
      expect(new TextEncoder().encode(metadata).byteLength).toBeLessThan(1024)
      for (const value of ['fake message text', 'fake-user-name']) expect(metadata).not.toContain(value)
      for (const value of ['fake message text', 'fake-user-name', 'U000TEST']) {
        expect(logLines().join('\n')).not.toContain(value)
      }
    })
  })

  describe('the instant ack (D1)', () => {
    const postTexts = () =>
      slackCalls(network.calls)
        .filter((call) => call.method === 'chat.postMessage')
        .map((call) => call.body)

    test('a routed top-level message is answered at once, naming the workstream, before the relay attempt', async () => {
      expect((await send(messagePayload({text: 'forge: hello'}), fakeKv())).status).toBe(200)
      expect(postTexts()).toContainEqual({
        channel: 'C000TEST',
        text: 'Got it, routed to Forge. It will answer here.',
        thread_ts: TS,
      })
      // "At once" means before the relay attempt, not just before send() returns.
      const ackIndex = network.calls.findIndex((call) => call.url.includes('slack.com/api/chat.postMessage'))
      const relayIndex = network.calls.findIndex((call) => !call.url.includes('slack.com'))
      expect(ackIndex).toBeGreaterThanOrEqual(0)
      expect(relayIndex).toBeGreaterThan(ackIndex)
    })

    test('a failing instant ack is logged, not retried, and never blocks delivery (AC-32)', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/chat.postMessage')
          ? Response.json({ok: false, error: 'channel_not_found'})
          : okFetch(call),
      )
      await send(messagePayload(), fakeKv())
      const attempts = slackCalls(network.calls).filter((call) => call.method === 'chat.postMessage')
      expect(attempts).toHaveLength(1)
      expect(logged()).toContainEqual({...FIELDS, outcome: 'failed', ws: 'root', via: 'channel'})
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('the ack lands while the relay is still hanging: it never waits for delivery', async () => {
      let releaseRelay!: (response: Response) => void
      network.restore()
      network = stubFetch((call) => {
        if (call.url.includes('slack.com')) return okFetch(call)
        return new Promise<Response>((resolve) => {
          releaseRelay = resolve
        })
      })
      const response = await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv}),
        track.ctx,
      )
      expect(response.status).toBe(200)
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && !network.calls.some((call) => !call.url.includes('slack.com'))) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      // The relay attempt has started and is still hanging, yet the ack already landed.
      expect(slackCalls(network.calls).map((call) => call.body?.text)).toContain(
        'Got it, routed to Root. It will answer here.',
      )
      releaseRelay(new Response('{}', {status: 200}))
      await track.drain()
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('delivery does not wait on the ack: a hanging chat.postMessage cannot delay the relay (AC-32)', async () => {
      let releaseAck!: (response: Response) => void
      network.restore()
      network = stubFetch((call) => {
        if (call.url.includes('slack.com/api/chat.postMessage')) {
          return new Promise<Response>((resolve) => {
            releaseAck = resolve
          })
        }
        return okFetch(call)
      })
      const response = await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv}),
        track.ctx,
      )
      expect(response.status).toBe(200)
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && !logged().some((line) => line.outcome === 'delivered')) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      // Delivered while the ack is still hanging; the deadline started when deliver() did, not after the ack.
      expect(logged()).toContainEqual(DELIVERED)
      releaseAck(Response.json({ok: true}))
      await track.drain()
    })

    test('the instant ack replaces the post-acceptance reply: no "Sent to" after the 2xx', async () => {
      await send(messagePayload(), fakeKv())
      const texts = slackCalls(network.calls).map((call) => call.body?.text)
      expect(texts).toContain('Got it, routed to Root. It will answer here.')
      expect(texts.some((text) => typeof text === 'string' && text.startsWith('Sent to '))).toBe(false)
    })

    test('a retried event is a duplicate: the ack is not posted twice', async () => {
      const kv = fakeKv()
      await send(messagePayload(), kv)
      await send(messagePayload(), kv)
      const acks = postTexts().filter(
        (body) => typeof body?.text === 'string' && body.text.startsWith('Got it, routed to '),
      )
      expect(acks).toHaveLength(1)
    })

    test('the instant ack ts is noted in the inbox, for the fast-lane pickup reaction', async () => {
      const queue = fakeInboxQueue()
      await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv, INBOX_QUEUE: queue.namespace}),
        track.ctx,
      )
      await track.drain()
      const [entry] = listCall(queue.rows, undefined, NOW_SECONDS * 1000)
      expect(entry).toBeDefined()
      expect(ackCall(queue.rows, entry?.id ?? '', true, NOW_SECONDS * 1000)).toEqual({kind: 'react', ackTs: POSTED_TS})
    })

    test('a pickup that arrived before the instant ack is marked by the instant ack itself, once', async () => {
      const queue = fakeInboxQueue()
      // The runner's picked-up ack won the race: it waits in the inbox for the instant ack's ts.
      ackCall(queue.rows, inboxId(NOW_SECONDS * 1000, 'C000TEST', TS), true, NOW_SECONDS * 1000)
      await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv, INBOX_QUEUE: queue.namespace}),
        track.ctx,
      )
      await track.drain()
      expect(slackCalls(network.calls).filter((call) => call.method === 'reactions.add')).toEqual([
        {
          method: 'reactions.add',
          url: 'https://slack.com/api/reactions.add',
          body: {channel: 'C000TEST', timestamp: POSTED_TS, name: 'white_check_mark'},
        },
      ])
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('an instant ack whose answer has no ts notes nothing and still delivers', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/chat.postMessage') ? Response.json({ok: true}) : okFetch(call),
      )
      const queue = fakeInboxQueue()
      await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv, INBOX_QUEUE: queue.namespace}),
        track.ctx,
      )
      await track.drain()
      const [entry] = listCall(queue.rows, undefined, NOW_SECONDS * 1000)
      expect(ackCall(queue.rows, entry?.id ?? '', true, NOW_SECONDS * 1000)).toEqual({kind: 'waiting'})
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('a failed note costs only the reaction: logged as kv_limit, delivery unaffected', async () => {
      await postEvent(
        await slackRequest(messagePayload()),
        fakeEnv({}, {BRIDGE_KV: fakeKv().kv, INBOX_QUEUE: fakeInboxQueue({noteAck: true}).namespace}),
        track.ctx,
      )
      await track.drain()
      expect(logged()).toContainEqual({...FIELDS, outcome: 'kv_limit', ws: 'root', via: 'channel'})
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('a reply keeps the eyes reaction and gets no instant ack', async () => {
      const kv = fakeKv()
      await kv.kv.put('thread:C000TEST:1764092000.000100', 'forge')
      await send(messagePayload({ts: '1764092400.000200', thread_ts: '1764092000.000100'}), kv)
      const slack = slackCalls(network.calls)
      const texts = slack.map((call) => call.body?.text)
      expect(texts.some((text) => typeof text === 'string' && text.startsWith('Got it, routed to '))).toBe(false)
      expect(slack).toContainEqual({
        method: 'reactions.add',
        url: 'https://slack.com/api/reactions.add',
        body: {channel: 'C000TEST', timestamp: '1764092400.000200', name: 'eyes'},
      })
    })
  })

  describe('thread map (AC-24)', () => {
    const ROOT_TS = '1764092000.000100'
    const REPLY = {ts: '1764092400.000200', thread_ts: ROOT_TS}
    const CLAIM_KEY = `thread:C000TEST:${ROOT_TS}`

    test('a top-level message claims its own thread for the routed workstream, before the 200', async () => {
      const kv = fakeKv()
      expect((await send(messagePayload({text: 'forge: hello'}), kv)).status).toBe(200)
      expect(kv.calls.put[1]).toEqual({
        key: `thread:C000TEST:${TS}`,
        value: 'forge',
        options: {expirationTtl: 30 * 24 * 60 * 60},
      })
      expect(logged()).toEqual([
        {...FIELDS, outcome: 'recorded', ws: 'forge', via: 'prefix'},
        {...FIELDS, outcome: 'delivered', ws: 'forge', via: 'prefix', status: 200},
      ])
    })

    test('a reply in a claimed thread goes to the claimer, via thread (AC-23)', async () => {
      const kv = fakeKv()
      await kv.kv.put(CLAIM_KEY, 'forge')
      expect((await send(messagePayload(REPLY), kv)).status).toBe(200)
      expect(kv.calls.get).toContain(CLAIM_KEY)
      expect(kv.calls.put[1]?.options?.metadata).toMatchObject({event: 'reply', ws: 'forge', via: 'thread'})
      expect(logged()).toEqual([
        {...FIELDS, ts: REPLY.ts, outcome: 'recorded', ws: 'forge', via: 'thread'},
        {...FIELDS, ts: REPLY.ts, outcome: 'delivered', ws: 'forge', via: 'thread', status: 200},
      ])
    })

    test('replies never rewrite the claim, so its TTL runs out on its own', async () => {
      const kv = fakeKv()
      await kv.kv.put(CLAIM_KEY, 'forge')
      await send(messagePayload(REPLY), kv)
      expect(kv.calls.put.filter((put) => put.key === CLAIM_KEY)).toHaveLength(1)
    })

    test('a directive in a reply routes that message only and the claim is unchanged (AC-23)', async () => {
      const kv = fakeKv()
      await kv.kv.put(CLAIM_KEY, 'forge')
      await send(messagePayload({...REPLY, text: 'root: one for root'}), kv)
      expect(kv.calls.put[1]?.options?.metadata).toMatchObject({ws: 'root', via: 'prefix'})
      expect(await kv.kv.get(CLAIM_KEY)).toBe('forge')

      // The next plain reply still follows the claim.
      await send(messagePayload({...REPLY, ts: '1764092400.000300'}), kv)
      expect(kv.calls.put.at(-1)?.options?.metadata).toMatchObject({ws: 'forge', via: 'thread'})
    })

    test('a claim after the top-level write wins for the following replies', async () => {
      const kv = fakeKv()
      const env = fakeEnv({}, {BRIDGE_KV: kv.kv})
      await send(messagePayload({ts: ROOT_TS}), kv)
      expect(kv.calls.put[1]).toMatchObject({key: CLAIM_KEY, value: 'root'})

      const claim = new Request('https://bridge.test/claim', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${FAKE_SECRETS.BRIDGE_TOKEN}`},
        body: JSON.stringify({channel: 'C000TEST', thread_ts: ROOT_TS, ws: 'forge'}),
      })
      expect((await worker.fetch(claim, env, fakeCtx)).status).toBe(200)

      await send(messagePayload(REPLY), kv)
      expect(kv.calls.put.at(-1)?.options?.metadata).toMatchObject({ws: 'forge', via: 'thread'})
    })

    test('a failed claim read logs kv_limit and routes by channel', async () => {
      const kv = fakeKv({get: true})
      expect((await send(messagePayload(REPLY), kv)).status).toBe(200)
      expect(logged()).toEqual([
        {...FIELDS, ts: REPLY.ts, outcome: 'kv_limit'},
        {...FIELDS, ts: REPLY.ts, outcome: 'kv_limit'},
        {...FIELDS, ts: REPLY.ts, outcome: 'recorded', ws: 'root', via: 'channel'},
        {...FIELDS, ts: REPLY.ts, outcome: 'delivered', ws: 'root', via: 'channel', status: 200},
      ])
      expect(kv.calls.put).toHaveLength(1)
    })

    test('a failed claim read routes a directive-bearing reply by channel', async () => {
      const kv = fakeKv({get: true})
      expect((await send(messagePayload({...REPLY, text: 'forge: hello'}), kv)).status).toBe(200)
      expect(logged()).toEqual([
        {...FIELDS, ts: REPLY.ts, outcome: 'kv_limit'},
        {...FIELDS, ts: REPLY.ts, outcome: 'kv_limit'},
        {...FIELDS, ts: REPLY.ts, outcome: 'recorded', ws: 'root', via: 'channel'},
        {...FIELDS, ts: REPLY.ts, outcome: 'delivered', ws: 'root', via: 'channel', status: 200},
      ])
      expect(kv.calls.put[0]?.options?.metadata).toMatchObject({ws: 'root', via: 'channel'})
    })

    test('a failed claim write logs kv_limit and still records the message', async () => {
      const kv = fakeKv()
      const failingClaimWrites = {
        ...kv.kv,
        put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
          if (key.startsWith('thread:')) throw new Error('fake KV put failure')
          return kv.kv.put(key, value, options)
        },
      } as KVNamespace
      expect((await send(messagePayload(), {...kv, kv: failingClaimWrites})).status).toBe(200)
      expect(logged()).toEqual([
        {...FIELDS, outcome: 'kv_limit'},
        {...FIELDS, outcome: 'recorded', ws: 'root', via: 'channel'},
        DELIVERED,
      ])
      expect(kv.calls.put).toHaveLength(1)
    })
  })

  describe('user_name (AC-33)', () => {
    const envelope = () => relayPosts(network.calls)[0]?.body

    test('the display name is preferred', async () => {
      await send(messagePayload())
      expect(envelope()).toMatchObject({user_name: 'Fake Display'})
    })

    test('an empty display name falls back to the real name', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/users.info')
          ? Response.json({ok: true, user: {profile: {display_name: '', real_name: 'Fake Real'}}})
          : okFetch(call),
      )
      await send(messagePayload())
      expect(envelope()).toMatchObject({user_name: 'Fake Real'})
    })

    test('a failing users.info falls back to the user id in the envelope, never in the logs', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/users.info')
          ? Response.json({ok: false, error: 'user_not_found'})
          : okFetch(call),
      )
      await send(messagePayload())
      expect(envelope()).toMatchObject({user_name: 'U000TEST', user: 'U000TEST'})
      expect(logLines().join('\n')).not.toContain('U000TEST')
      // The failing Slack call is logged and the delivery still succeeds (AC-32).
      expect(logged()).toContainEqual({...FIELDS, outcome: 'failed', ws: 'root', via: 'channel'})
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('a users.info timeout falls back the same way and logs the failed call', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/users.info')
          ? Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
          : okFetch(call),
      )
      await send(messagePayload())
      expect(envelope()).toMatchObject({user_name: 'U000TEST', user: 'U000TEST'})
      expect(logLines().join('\n')).not.toContain('U000TEST')
      expect(logged()).toContainEqual({...FIELDS, outcome: 'failed', ws: 'root', via: 'channel'})
      expect(logged()).toContainEqual(DELIVERED)
    })

    test('a malformed users.info response falls back to the user id and logs the failed call', async () => {
      network.restore()
      network = stubFetch((call) =>
        call.url.includes('slack.com/api/users.info')
          ? Response.json({ok: true, user: {profile: {display_name: {nested: 'object'}}}})
          : okFetch(call),
      )
      await send(messagePayload())
      expect(envelope()).toMatchObject({user_name: 'U000TEST', user: 'U000TEST'})
      expect(logLines().join('\n')).not.toContain('U000TEST')
      expect(logged()).toContainEqual({...FIELDS, outcome: 'failed', ws: 'root', via: 'channel'})
      expect(logged()).toContainEqual(DELIVERED)
    })
  })
})
