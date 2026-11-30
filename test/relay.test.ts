import {afterEach, describe, expect, test} from 'bun:test'

import type {RouteDecision} from '@domain/route'
import {DEFAULT_TIMING, deliver} from '@application/deliver'

import {fakeDelivery, message, NOW_MS} from './support/delivery'
import type {FetchCall} from './support/fetch'
import {relayPosts, slackCalls} from './support/fetch'

const FORGE: RouteDecision = {ws: 'forge', kind: 'top', via: 'prefix'}

let restore = () => {}
afterEach(() => restore())

describe('relay delivery (AC-28, AC-29)', () => {
  test("the request goes only to the workstream's URL with its X-Webhook-Secret (AC-28)", async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    expect(await deliver(fake.deps, message({text: 'forge: hi'}), FORGE)).toBe('delivered')

    const posts = relayPosts(fake.network.calls)
    expect(posts).toHaveLength(1)
    const relayCall = fake.network.calls.find((call) => !call.url.includes('slack.com'))
    expect(relayCall?.url).toBe('https://relay.test/forge')
    expect(posts[0]?.init?.method).toBe('POST')
    const headers = posts[0]?.init?.headers as Record<string, string>
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['X-Webhook-Secret']).toBe('fake-forge-relay-secret')
    expect(posts[0]?.body).toMatchObject({source: 'crucible-bridge', ws: 'forge', user_name: 'Fake Display'})
    expect(fake.logs).toContainEqual({
      channel: 'C000TEST',
      ts: '1764092400.000100',
      ws: 'forge',
      via: 'prefix',
      outcome: 'delivered',
      status: 200,
    })
  })

  test('a 5xx is retried after 2 s, then delivered', async () => {
    let calls = 0
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com')
          ? Response.json({ok: true})
          : ++calls === 1
            ? new Response('{}', {status: 500})
            : new Response('{}', {status: 200}),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('delivered')
    expect(relayPosts(fake.network.calls)).toHaveLength(2)
    expect(fake.sleeps).toEqual([2_000])
  })

  test('two 5xx are retried after 2 s and 6 s', async () => {
    let calls = 0
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com')
          ? Response.json({ok: true})
          : ++calls <= 2
            ? new Response('{}', {status: 503})
            : new Response('{}', {status: 200}),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('delivered')
    expect(fake.sleeps).toEqual([2_000, 6_000])
  })

  test('a network error is retried like a 5xx', async () => {
    let calls = 0
    const fake = fakeDelivery({
      fetch: (call) => {
        if (call.url.includes('slack.com')) return Response.json({ok: true})
        if (++calls === 1) throw new TypeError('fake network error')
        return new Response('{}', {status: 200})
      },
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('delivered')
    expect(fake.sleeps).toEqual([2_000])
  })

  test('a relay that hangs on every attempt is pending with the D2 notice before the deadline', async () => {
    // The fake hangs for real: it settles only when postRelay's timeout signal aborts it, then the clock pays the
    // 5 s the attempt ran. Without the timeout the test itself would time out.
    const hang = (call: FetchCall) => {
      if (call.url.includes('slack.com')) return Response.json({ok: true})
      return new Promise<Response>((_resolve, reject) => {
        const signal = call.init?.signal
        if (signal === null || signal === undefined) {
          reject(new Error('no timeout signal on the relay call'))
          return
        }
        signal.addEventListener('abort', () => {
          fake.advance(5_000)
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException('The operation timed out', 'TimeoutError'),
          )
        })
      })
    }
    const fake = fakeDelivery({fetch: hang})
    restore = fake.restore
    // A 20 ms timeout keeps the real wait short; the fake clock still pays the 5 s an attempt would take.
    expect(await deliver(fake.deps, message(), FORGE, undefined, {...DEFAULT_TIMING, attemptTimeoutMs: 20})).toBe(
      'pending',
    )
    // Attempts at t=0 and t=7s; the t=18s attempt could not finish by t=20s, so pending at t=12s < deadline.
    expect(relayPosts(fake.network.calls)).toHaveLength(2)
    expect(fake.sleeps).toEqual([2_000])
    expect(fake.deps.now()).toBe(NOW_MS + 12_000)
    expect(fake.kv.calls.put.map((put) => put.key)).toEqual(['pending:C000TEST:1764092400.000100'])
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not reach Forge yet, retrying.')
  })

  test('every attempt reserves first: two 5xx and the success cost three grants (AC-30)', async () => {
    let calls = 0
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com')
          ? Response.json({ok: true})
          : ++calls <= 2
            ? new Response('{}', {status: 503})
            : new Response('{}', {status: 200}),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('delivered')
    expect(relayPosts(fake.network.calls)).toHaveLength(3)
    expect(fake.gate.calls.filter((call) => call.ws === 'forge')).toHaveLength(3)
  })

  test('a redirect is never followed: the 302 is the permanent response it is', async () => {
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com')
          ? Response.json({ok: true})
          : new Response('{}', {status: 302, headers: {Location: 'https://evil.test/login'}}),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('failed')
    const posts = relayPosts(fake.network.calls)
    expect(posts).toHaveLength(1)
    // The assertion that matters: the call itself opts out of following, so evil.test is never contacted.
    expect(posts[0]?.init?.redirect).toBe('manual')
    expect(fake.network.calls.some((call) => call.url.includes('evil.test'))).toBe(false)
    expect(fake.logs).toContainEqual({
      channel: 'C000TEST',
      ts: '1764092400.000100',
      ws: 'forge',
      via: 'prefix',
      outcome: 'failed',
      status: 302,
    })
  })

  test('a retry that would push the pending write and notice past the deadline goes to pending instead', async () => {
    // Attempts of 5 s and 1 s: the 6 s wait plus a 5 s attempt plus finalization would end past t=20 s.
    let calls = 0
    const fake = fakeDelivery({
      fetch: (call) => {
        if (call.url.includes('slack.com')) return Response.json({ok: true})
        calls += 1
        fake.advance(calls === 1 ? 5_000 : 1_000)
        return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
      },
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    expect(relayPosts(fake.network.calls)).toHaveLength(2)
    expect(fake.sleeps).toEqual([2_000])
    // Pending at t=8 s, so the pending write and the D2 notice finish well inside the response budget.
    expect(fake.deps.now()).toBe(NOW_MS + 8_000)
    expect(fake.kv.calls.put.map((put) => put.key)).toEqual(['pending:C000TEST:1764092400.000100'])
    expect(slackCalls(fake.network.calls).map((call) => call.body?.text)).toContain(
      'Could not reach Forge yet, retrying.',
    )
  })

  test('users.info and the gate call count toward the deadline', async () => {
    const fake = fakeDelivery({
      fetch: (call) => {
        if (call.url.includes('slack.com/api/users.info')) {
          fake.advance(3_000)
          return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
        }
        if (call.url.includes('slack.com')) return Response.json({ok: true})
        fake.advance(5_000)
        return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'))
      },
    })
    restore = fake.restore
    const gate = fake.deps.gate
    fake.deps.gate = {
      reserve: async (ws, nowMs) => {
        fake.advance(2_000)
        return gate.reserve(ws, nowMs)
      },
      claimAlert: (ws, hour) => gate.claimAlert(ws, hour),
    }
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    // 3 s users.info + 2 s reserve + one 5 s attempt: pending at t=10 s; the retry would end past t=20 s.
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    expect(fake.deps.now()).toBe(NOW_MS + 10_000)
    const outcomes = fake.logs.map((line) => line.outcome)
    expect(outcomes).toContain('failed') // the users.info call
    expect(outcomes).toContain('pending')
  })

  test('429 goes straight to pending without a retry', async () => {
    const fake = fakeDelivery({
      fetch: (call) => (call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 429})),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    expect(fake.sleeps).toEqual([])
    const pending = fake.kv.calls.put.find((put) => put.key.startsWith('pending:'))
    expect(JSON.parse(pending?.value ?? '{}')).toMatchObject({attempts: 1})
  })

  test.each([401, 404, 413])('a %i is not retried: give up with the notice and the alert', async (code) => {
    const fake = fakeDelivery({
      fetch: (call) =>
        call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: code}),
    })
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('failed')
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
    expect(fake.kv.calls.put.some((put) => put.key.startsWith('pending:'))).toBe(false)

    const slack = slackCalls(fake.network.calls)
    const giveUp = slack.find(
      (call) => call.body?.text === 'Could not deliver this to Forge. The maintainers have been told.',
    )
    expect(giveUp?.body).toMatchObject({channel: 'C000TEST', thread_ts: '1764092400.000100'})
    const alert = slack.find((call) => String(call.body?.text).startsWith('Slack bridge:'))
    expect(alert?.body).toEqual({
      channel: 'C000TEST',
      text: 'Slack bridge: could not deliver 1 message(s) to Forge. Check its relay.',
    })
    expect(fake.logs).toContainEqual({
      channel: 'C000TEST',
      ts: '1764092400.000100',
      ws: 'forge',
      via: 'prefix',
      outcome: 'failed',
      status: code,
    })
  })
})
