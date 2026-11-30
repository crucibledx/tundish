import {afterEach, describe, expect, test} from 'bun:test'

import type {RouteDecision} from '@domain/route'
import {deliver} from '@application/deliver'
import {retryPending} from '@application/retry-pending'
import {doRelayGate} from '@infrastructure/gate-client'
import {kvPendingStore} from '@infrastructure/pending-store'

import {fakeDelivery, message} from './support/delivery'
import {relayPosts, slackCalls} from './support/fetch'
import {fakeGate} from './support/gate'
import {fakeKv} from './support/kv'

const FORGE: RouteDecision = {ws: 'forge', kind: 'top', via: 'prefix'}

let restore = () => {}
afterEach(() => restore())

describe('KV failures (AC-42)', () => {
  test('a failed relay-gate call holds the envelope 10 minutes out with the retrying notice, logging kv_limit', async () => {
    const fake = fakeDelivery({gate: fakeGate({reserve: true})})
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    const entry = JSON.parse(fake.kv.calls.put.find((put) => put.key.startsWith('pending:'))?.value ?? '{}') as {
      not_before: string
    }
    expect(Date.parse(entry.not_before) - fake.deps.now()).toBe(10 * 60_000)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not reach Forge yet, retrying.')
    expect(texts).not.toContain('Forge is at its hourly limit; this will be sent after 18:00 UTC.')
    expect(fake.logs.map((line) => line.outcome)).toEqual(['kv_limit', 'pending'])
  })

  test('a slow relay-gate call (over 2 s) is held the same way', async () => {
    const fake = fakeDelivery({gate: fakeGate({hang: true})})
    restore = fake.restore
    fake.deps.gate = doRelayGate(fake.gate.namespace, 30)
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    expect(relayPosts(fake.network.calls)).toHaveLength(0)
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not reach Forge yet, retrying.')
    expect(fake.logs.map((line) => line.outcome)).toEqual(['kv_limit', 'pending'])
  })

  test('a failed pending write after a gate outage gives up with the D2 notice', async () => {
    const fake = fakeDelivery({gate: fakeGate({reserve: true})})
    restore = fake.restore
    fake.deps.pending = kvPendingStore(fakeKv({put: true}).kv)
    expect(await deliver(fake.deps, message(), FORGE)).toBe('failed')
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not deliver this to Forge. The maintainers have been told.')
    expect(fake.logs.map((line) => line.outcome)).toContain('failed')
  })

  test('a failed cron list skips the run and logs kv_limit', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    fake.deps.pending = kvPendingStore(fakeKv({list: true}).kv)
    await retryPending(fake.deps)
    expect(fake.logs).toEqual([{outcome: 'kv_limit'}])
    expect(fake.gate.calls).toHaveLength(0)
    expect(relayPosts(fake.network.calls)).toHaveLength(0)
  })
})
