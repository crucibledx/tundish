import {afterEach, describe, expect, test} from 'bun:test'

import type {RouteDecision} from '@domain/route'
import {deliver} from '@application/deliver'
import {webApiClient} from '@infrastructure/slack-client'

import {fakeDelivery, message} from './support/delivery'
import type {FetchCall} from './support/fetch'
import {slackCalls} from './support/fetch'

const FORGE_TOP: RouteDecision = {ws: 'forge', kind: 'top', via: 'prefix'}
const REPLY = message({ts: '1764092400.000200', thread_ts: '1764092000.000100'})
const FORGE_REPLY: RouteDecision = {ws: 'forge', kind: 'reply', via: 'thread'}

let restore = () => {}
afterEach(() => restore())

const slackText = (fake: ReturnType<typeof fakeDelivery>) =>
  slackCalls(fake.network.calls).map((call) => ({method: call.method, body: call.body}))

describe('acks and notices (AC-32)', () => {
  test('a delivered top-level message adds no ack: the instant ack already answered in the request path', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await deliver(fake.deps, message(), FORGE_TOP)
    const slack = slackText(fake)
    expect(slack.some((call) => call.method === 'chat.postMessage')).toBe(false)
    expect(slack.some((call) => call.method === 'reactions.add')).toBe(false)
  })

  test('a delivered reply gets the eyes reaction, not a thread reply', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    await deliver(fake.deps, REPLY, FORGE_REPLY)
    const slack = slackText(fake)
    expect(slack).toContainEqual({
      method: 'reactions.add',
      body: {channel: 'C000TEST', timestamp: '1764092400.000200', name: 'eyes'},
    })
    expect(slack.some((call) => call.method === 'chat.postMessage')).toBe(false)
  })

  test('the not-connected note names both workstreams and follows the 2xx', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    const fallback: RouteDecision = {ws: 'root', kind: 'top', via: 'channel', unconnected: 'ember'}
    await deliver(fake.deps, message({text: 'ember: hi'}), fallback)
    const texts = slackText(fake).map((call) => call.body?.text)
    expect(texts).not.toContain('Sent to Root.')
    expect(texts).toContain('Ember is not connected yet; sent to Root.')
  })

  test('neither the ack nor the note is posted when the relay never answers 2xx', async () => {
    const fake = fakeDelivery({
      fetch: (call) => (call.url.includes('slack.com') ? Response.json({ok: true}) : new Response('{}', {status: 401})),
    })
    restore = fake.restore
    const fallback: RouteDecision = {ws: 'root', kind: 'top', via: 'channel', unconnected: 'ember'}
    await deliver(fake.deps, message({text: 'ember: hi'}), fallback)
    const texts = slackText(fake).map((call) => call.body?.text)
    expect(texts).not.toContain('Sent to Root.')
    expect(texts).not.toContain('Ember is not connected yet; sent to Root.')
    expect(texts).toContain('Could not deliver this to Root. The maintainers have been told.')
  })

  test('a Slack API call times out after 3 s and is logged, not retried; delivery is unaffected', async () => {
    const hangingSlack = (call: FetchCall) => {
      if (!call.url.includes('slack.com')) return new Response('{}', {status: 200})
      return new Promise<Response>((_resolve, reject) => {
        call.init?.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')))
      })
    }
    const fake = fakeDelivery({fetch: hangingSlack})
    restore = fake.restore
    // A 30 ms timeout stands in for the 3 s of the spec; the assertion is that the call gives up, not how long it took.
    fake.deps.slack = webApiClient('xoxb-fake', globalThis.fetch, 30)
    expect(await deliver(fake.deps, REPLY, FORGE_REPLY)).toBe('delivered')

    const attempts = slackCalls(fake.network.calls).filter((call) => call.method === 'reactions.add')
    expect(attempts).toHaveLength(1)
    expect(fake.logs).toContainEqual({
      channel: 'C000TEST',
      ts: '1764092400.000200',
      ws: 'forge',
      via: 'thread',
      outcome: 'delivered',
      status: 200,
    })
    expect(fake.logs).toContainEqual({
      channel: 'C000TEST',
      ts: '1764092400.000200',
      ws: 'forge',
      via: 'thread',
      outcome: 'failed',
    })
  })

  test('a failing Slack call is logged and never retried', async () => {
    const fake = fakeDelivery({
      fetch: (call) => {
        if (call.url.includes('slack.com')) throw new TypeError('fake Slack outage')
        return new Response('{}', {status: 200})
      },
    })
    restore = fake.restore
    expect(await deliver(fake.deps, REPLY, FORGE_REPLY)).toBe('delivered')
    expect(slackCalls(fake.network.calls)).toHaveLength(2) // users.info, then one reactions.add attempt
    expect(fake.logs.map((line) => line.outcome)).toEqual(['failed', 'delivered', 'failed']) // users.info, relay, ack
  })
})
