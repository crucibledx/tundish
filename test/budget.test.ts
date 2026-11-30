import {afterEach, describe, expect, test} from 'bun:test'

import type {RouteDecision} from '@domain/route'
import {deliver} from '@application/deliver'

import {fakeDelivery, message, NOW_MS} from './support/delivery'
import {relayPosts, slackCalls} from './support/fetch'
import {fakeGate} from './support/gate'

const FORGE: RouteDecision = {ws: 'forge', kind: 'top', via: 'prefix'}
const HOUR = 3_600_000

let restore = () => {}
afterEach(() => restore())

describe('hourly budget (AC-30)', () => {
  test('the request path reserves before it sends', async () => {
    const fake = fakeDelivery()
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('delivered')
    expect(fake.gate.calls).toEqual([{ws: 'forge', nowMs: NOW_MS}])
    expect(relayPosts(fake.network.calls)).toHaveLength(1)
  })

  test('a refusal holds the envelope with not_before = retry_at and the hold notice', async () => {
    const gate = fakeGate()
    // Spend the whole forge budget for this hour.
    const stub = gate.namespace.get(gate.namespace.idFromName('forge')) as unknown as {
      reserve(now: number): Promise<unknown>
    }
    for (let i = 0; i < 50; i++) await stub.reserve(NOW_MS)

    const fake = fakeDelivery({gate})
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    expect(relayPosts(fake.network.calls)).toHaveLength(0)

    const entry = JSON.parse(fake.kv.calls.put.find((put) => put.key.startsWith('pending:'))?.value ?? '{}') as {
      attempts: number
      not_before: string
      deadline: string
    }
    expect(entry.attempts).toBe(0)
    expect(entry.not_before).toBe('2025-11-25T18:00:00.000Z')
    expect(entry.deadline).toBe(new Date(NOW_MS + HOUR).toISOString())

    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Forge is at its hourly limit; this will be sent after 18:00 UTC.')
    expect(texts).not.toContain('Could not reach Forge yet, retrying.')
  })

  test('a failed gate call holds with not_before 10 minutes out and the retrying notice, not the hold notice', async () => {
    const fake = fakeDelivery({gate: fakeGate({reserve: true})})
    restore = fake.restore
    expect(await deliver(fake.deps, message(), FORGE)).toBe('pending')
    expect(relayPosts(fake.network.calls)).toHaveLength(0)

    const entry = JSON.parse(fake.kv.calls.put.find((put) => put.key.startsWith('pending:'))?.value ?? '{}') as {
      not_before: string
    }
    expect(entry.not_before).toBe(new Date(NOW_MS + 10 * 60_000).toISOString())
    const texts = slackCalls(fake.network.calls).map((call) => call.body?.text)
    expect(texts).toContain('Could not reach Forge yet, retrying.')
    expect(fake.logs.map((line) => line.outcome)).toEqual(['kv_limit', 'pending'])
  })
})
