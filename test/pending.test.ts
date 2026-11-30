import {afterEach, describe, expect, test} from 'bun:test'

import {type Envelope, relayEnvelope} from '@domain/envelope'
import {retryPending} from '@application/retry-pending'
import type {PendingEntry} from '@infrastructure/pending-store'

import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {relayPosts, slackCalls} from './support/fetch'

const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const TOP = relayEnvelope(message(), {ws: 'forge', kind: 'top'}, 'Fake Display')
const KEY = (ts: string) => `pending:C000TEST:${ts}`

let restore = () => {}
afterEach(() => restore())

async function seed(
  fake: ReturnType<typeof fakeDelivery>,
  ts: string,
  envelope: Envelope,
  schedule: {attempts?: number; not_before?: string; deadline?: string; instant_ack_attempted?: boolean} = {},
): Promise<void> {
  const entry: PendingEntry = {
    envelope,
    attempts: schedule.attempts ?? 0,
    not_before: schedule.not_before ?? iso(NOW_MS - 60_000),
    deadline: schedule.deadline ?? iso(NOW_MS + HOUR),
    instant_ack_attempted: schedule.instant_ack_attempted,
  }
  await fake.deps.pending.put(envelope.channel, ts, entry)
}

const stored = (fake: ReturnType<typeof fakeDelivery>, ts: string) => fake.kv.kv.get(KEY(ts)) as Promise<string | null>

describe('pending cron (AC-31)', () => {
  test('handles at most 8 entries, expired first, then the oldest message first', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    // Live entries, oldest first by ts; the two newest must wait for the next run.
    for (let i = 0; i < 8; i++) await seed(fake, `1764092400.00010${i}`, TOP)
    // Two expired entries with the newest keys: they must jump the queue.
    await seed(fake, '1764092400.000108', TOP, {deadline: iso(NOW_MS - 3_600_000)})
    await seed(fake, '1764092400.000109', TOP, {deadline: iso(NOW_MS - 1_800_000)})

    await retryPending(fake.deps)

    // 6 live retries (the expired two took the first slots) + 2 give-ups.
    expect(relayPosts(fake.network.calls)).toHaveLength(6)
    expect(fake.kv.calls.delete.sort()).toEqual([0, 1, 2, 3, 4, 5, 8, 9].map((i) => KEY(`1764092400.00010${i}`)).sort())
    expect(await stored(fake, '1764092400.000106')).not.toBeNull()
    expect(await stored(fake, '1764092400.000107')).not.toBeNull()
  })

  test('the oldest message goes first across channels, not the lexicographically first key', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    // Eight newer messages in a channel whose keys sort before C000TEST's.
    for (let i = 0; i < 8; i++) {
      const newer = relayEnvelope(
        message({channel: 'C000AAAA', ts: `1764092500.00010${i}`}),
        {ws: 'forge', kind: 'top'},
        'Fake Display',
      )
      await seed(fake, newer.ts, newer)
    }
    // One older message in C000TEST: a key sort would starve it behind all eight.
    const older = relayEnvelope(message({ts: '1764092300.000100'}), {ws: 'forge', kind: 'top'}, 'Fake Display')
    await seed(fake, older.ts, older)

    await retryPending(fake.deps)

    expect(relayPosts(fake.network.calls)).toHaveLength(8)
    expect(fake.kv.calls.delete).toContain(KEY(older.ts))
    // The newest message of the other channel waits for the next run.
    expect(await fake.kv.kv.get('pending:C000AAAA:1764092500.000107')).not.toBeNull()
  })

  test('a re-routed entry logs and alerts the workstream it went to, also on a permanent failure', async () => {
    const fake = fakeDelivery({
      fetch: (call) => (call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 401})),
    })
    restore = fake.restore
    const ember = relayEnvelope(message({text: 'ember: hi'}), {ws: 'ember', kind: 'top'}, 'Fake Display')
    await seed(fake, ember.ts, ember)

    await retryPending(fake.deps)

    // Ember was re-routed to Root and Root's relay failed: the notice, the alert and the log name Root.
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Root. The maintainers have been told.')
    expect(texts).not.toContain('Could not deliver this to Ember. The maintainers have been told.')
    expect(texts).toContain('Slack bridge: could not deliver 1 message(s) to Root. Check its relay.')
    expect(fake.logs).toContainEqual({channel: 'C000TEST', ts: ember.ts, ws: 'root', outcome: 'failed', status: 401})
    expect(fake.kv.calls.delete).toEqual([KEY(ember.ts)])
  })

  test('future holds do not consume the batch: a due entry behind eight of them is retried (AC-31)', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    // Eight older budget holds, none due before the next run.
    for (let i = 0; i < 8; i++) {
      const held = relayEnvelope(message({ts: `1764092300.00010${i}`}), {ws: 'forge', kind: 'top'}, 'Fake Display')
      await seed(fake, held.ts, held, {not_before: iso(NOW_MS + 20 * 60_000)})
    }
    // One due entry, newer than all eight.
    await seed(fake, TOP.ts, TOP)
    await retryPending(fake.deps)
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
  })

  test('an entry whose deadline passes while an earlier entry is processed gets the give-up, not a retry', async () => {
    const fake = fakeDelivery({
      fetch: (call) => {
        if (call.url.includes('slack.com')) return Response.json({ok: true})
        fake.advance(10_000)
        return new Response('{}', {status: 200})
      },
    })
    restore = fake.restore
    // The older entry's relay call takes 10 s...
    const older = relayEnvelope(message({ts: '1764092300.000100'}), {ws: 'forge', kind: 'top'}, 'Fake Display')
    await seed(fake, older.ts, older)
    // ...pushing the newer one 5 s past its deadline before its turn.
    await seed(fake, TOP.ts, TOP, {deadline: iso(NOW_MS + 5_000)})
    await retryPending(fake.deps)
    // One retry (the older entry), one give-up (the newer); both are deleted.
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Forge. The maintainers have been told.')
    expect(fake.kv.calls.delete.sort()).toEqual([KEY(older.ts), KEY(TOP.ts)].sort())
  })

  test('a held fallback envelope acks with the not-connected note after the cron retry (AC-32)', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    const fallback = relayEnvelope(message({text: 'ember: hi'}), {ws: 'root', kind: 'top'}, 'Fake Display')
    await fake.deps.pending.put(fallback.channel, fallback.ts, {
      envelope: fallback,
      attempts: 0,
      not_before: iso(NOW_MS - 60_000),
      deadline: iso(NOW_MS + HOUR),
      unconnected: 'ember',
    })
    await retryPending(fake.deps)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).not.toContain('Sent to Root.')
    expect(texts).toContain('Ember is not connected yet; sent to Root.')
    expect(fake.kv.calls.delete).toEqual([KEY(fallback.ts)])
  })

  test('an entry past its deadline gets the give-up notice and is deleted, even one only ever budget-held', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await seed(fake, TOP.ts, TOP, {attempts: 0, not_before: iso(NOW_MS + HOUR), deadline: iso(NOW_MS - 60_000)})
    await retryPending(fake.deps)

    expect(relayPosts(fake.network.calls)).toHaveLength(0)
    expect(fake.gate.calls).toHaveLength(0)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Forge. The maintainers have been told.')
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
  })

  test('an entry whose workstream lost its relay is re-routed by channel with the note', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    const ember = relayEnvelope(message({text: 'ember: hi'}), {ws: 'ember', kind: 'top'}, 'Fake Display')
    await seed(fake, ember.ts, ember)

    await retryPending(fake.deps)

    const posts = relayPosts(fake.network.calls)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.body).toMatchObject({ws: 'root'})
    expect(fake.network.calls.find((call) => !call.url.includes('slack.com'))?.url).toBe('https://relay.test/root')
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).not.toContain('Sent to Root.')
    expect(texts).toContain('Ember is not connected yet; sent to Root.')
    expect(fake.logs).toContainEqual({channel: 'C000TEST', ts: ember.ts, ws: 'root', outcome: 'delivered', status: 200})
    expect(fake.kv.calls.delete).toEqual([KEY(ember.ts)])
  })

  test('a future not_before is skipped: no gate call, entry kept', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await seed(fake, TOP.ts, TOP, {not_before: iso(NOW_MS + 5 * 60_000)})
    await retryPending(fake.deps)
    expect(fake.gate.calls).toHaveLength(0)
    expect(relayPosts(fake.network.calls)).toHaveLength(0)
    expect(fake.kv.calls.delete).toHaveLength(0)
  })

  test('a 2xx acks and deletes: eyes for a reply, no further ack for a top-level message', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    const reply = relayEnvelope(
      message({ts: '1764092400.000200', thread_ts: '1764092000.000100'}),
      {ws: 'forge', kind: 'reply'},
      'Fake Display',
    )
    await seed(fake, reply.ts, reply)
    await seed(fake, TOP.ts, TOP, {instant_ack_attempted: true})

    await retryPending(fake.deps)

    const slack = slackCalls(fake.network.calls)
    expect(slack).toContainEqual({
      method: 'reactions.add',
      url: 'https://slack.com/api/reactions.add',
      body: {channel: 'C000TEST', timestamp: '1764092400.000200', name: 'eyes'},
    })
    const texts = slack.map((call) => call.body?.text)
    expect(texts.some((text) => typeof text === 'string' && text.startsWith('Sent to '))).toBe(false)
    expect(texts.some((text) => typeof text === 'string' && text.startsWith('Got it, routed to '))).toBe(false)
    expect(fake.kv.calls.delete.sort()).toEqual([KEY(reply.ts), KEY(TOP.ts)].sort())
  })

  test('a legacy entry stored before the instant ack gets it once, on the retry that succeeds (D1)', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    // No instant_ack_attempted marker: this entry predates the instant ack and never got one.
    await seed(fake, TOP.ts, TOP)

    await retryPending(fake.deps)

    const acks = slackCalls(fake.network.calls).filter(
      (call) => typeof call.body?.text === 'string' && call.body.text.startsWith('Got it, routed to '),
    )
    expect(acks).toHaveLength(1)
    expect(acks[0]?.body).toMatchObject({text: 'Got it, routed to Forge. It will answer here.', thread_ts: TOP.ts})
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
  })

  test('a legacy ack is skipped when its marker cannot be persisted first (D1, no duplicate after a failed delete)', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await seed(fake, TOP.ts, TOP)
    const failingUpdate = {
      ...fake.deps.pending,
      update: () => Promise.reject(new Error('fake KV put failure')),
    }
    fake.deps.pending = failingUpdate

    await retryPending(fake.deps)

    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts.some((text) => typeof text === 'string' && text.startsWith('Got it, routed to '))).toBe(false)
    expect(fake.logs.filter((line) => line.outcome === 'kv_limit')).toHaveLength(1)
    // The delivery itself is unaffected: the entry is deleted as usual.
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
  })

  test('the cron never follows a redirect either: the 302 gives up at once', async () => {
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com')
          ? Response.json({ok: true})
          : new Response('{}', {status: 302, headers: {Location: 'https://evil.test/login'}}),
    })
    restore = fake.restore
    await seed(fake, TOP.ts, TOP)
    await retryPending(fake.deps)
    const posts = relayPosts(fake.network.calls)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.init?.redirect).toBe('manual')
    expect(fake.network.calls.some((call) => call.url.includes('evil.test'))).toBe(false)
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Forge. The maintainers have been told.')
  })

  test('a permanent response gives up at once with the notice and the alert', async () => {
    const fake = fakeDelivery({
      fetch: (call) => (call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 401})),
    })
    restore = fake.restore
    await seed(fake, TOP.ts, TOP)
    await retryPending(fake.deps)

    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Forge. The maintainers have been told.')
    expect(fake.kv.calls.delete).toEqual([KEY(TOP.ts)])
  })

  test('a retryable failure keeps the entry with attempts + 1 and a later not_before', async () => {
    const fake = fakeDelivery({
      fetch: (call) => (call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 500})),
    })
    restore = fake.restore
    await seed(fake, TOP.ts, TOP, {attempts: 2})
    await retryPending(fake.deps)

    expect(fake.kv.calls.delete).toHaveLength(0)
    const kept = JSON.parse((await stored(fake, TOP.ts)) ?? '{}') as PendingEntry
    expect(kept.attempts).toBe(3)
    expect(kept.not_before).toBe(iso(NOW_MS + 10 * 60_000))
    expect(kept.deadline).toBe(iso(NOW_MS + HOUR))
  })

  test('the alert posts once per workstream per hour, with the count of the run', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await seed(fake, '1764092400.000100', TOP, {deadline: iso(NOW_MS - 60_000)})
    await seed(fake, '1764092400.000200', TOP, {deadline: iso(NOW_MS - 60_000)})
    await retryPending(fake.deps)

    const alerts = () =>
      slackCalls(fake.network.calls).filter((call) => String(call.body?.text).startsWith('Slack bridge:'))
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]?.body).toEqual({
      channel: 'C000TEST',
      text: 'Slack bridge: could not deliver 2 message(s) to Forge. Check its relay.',
    })
    expect(fake.kv.calls.put.some((put) => put.key === 'alerted:forge:2025-11-25T17')).toBe(true)

    // A second give-up in the same hour alerts no more.
    await seed(fake, '1764092400.000300', TOP, {deadline: iso(NOW_MS - 60_000)})
    await retryPending(fake.deps)
    expect(alerts()).toHaveLength(1)
  })

  test('pending entries live 24 hours as a backstop', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await seed(fake, TOP.ts, TOP, {not_before: iso(NOW_MS + 5 * 60_000)})
    const put = fake.kv.calls.put.find((call) => call.key === KEY(TOP.ts))
    expect(put?.options?.expirationTtl).toBe(24 * 60 * 60)
  })
})
