import {describe, expect, test} from 'bun:test'

import type {Env} from '@infrastructure/env'
import {HOURLY_LIMIT, memoryReserveStore, RelayGate, reserveCall} from '@infrastructure/relay-gate'

const HOUR = 3_600_000
// 2025-11-25T17:40:00Z; the current hour ends at 18:00:00Z.
const NOW = 1_764_092_400_000
const HOUR_END = 1_764_093_600_000
const NEXT_HOUR_ISO = '2025-11-25T18:00:00.000Z'

const gate = (store = memoryReserveStore(), clock?: () => number) =>
  new RelayGate({} as DurableObjectState, {} as Env, store, clock)

describe('RelayGate (AC-30)', () => {
  test(`grants exactly ${HOURLY_LIMIT} reservations per workstream per UTC hour`, () => {
    const store = memoryReserveStore()
    for (let i = 0; i < HOURLY_LIMIT; i++) expect(reserveCall(store, NOW + i)).toEqual({ok: true})
    expect(reserveCall(store, NOW + HOURLY_LIMIT)).toEqual({ok: false, retry_at: NEXT_HOUR_ISO})
  })

  test('60 concurrent reserve calls grant exactly 50', async () => {
    const relayGate = gate()
    const results = await Promise.all(Array.from({length: 60}, (_, i) => relayGate.reserve(NOW + i)))
    expect(results.filter((result) => result.ok)).toHaveLength(HOURLY_LIMIT)
    const refused = results.find((result) => !result.ok)
    expect(refused).toEqual({ok: false, retry_at: NEXT_HOUR_ISO})
  })

  test('calls in the last 60 seconds of an hour are refused with retry_at 5 s into the next hour', () => {
    const store = memoryReserveStore()
    expect(reserveCall(store, HOUR_END - 60_000)).toEqual({ok: false, retry_at: '2025-11-25T18:00:05.000Z'})
    expect(reserveCall(store, HOUR_END - 1)).toEqual({ok: false, retry_at: '2025-11-25T18:00:05.000Z'})
    // …and the refusal did not spend a reservation: the new hour still has its full budget.
    expect(reserveCall(store, HOUR_END)).toEqual({ok: true})
  })

  test('a full hour refuses with retry_at at the next hour, which grants again', () => {
    const store = memoryReserveStore()
    for (let i = 0; i < HOURLY_LIMIT; i++) reserveCall(store, NOW)
    expect(reserveCall(store, NOW)).toEqual({ok: false, retry_at: NEXT_HOUR_ISO})
    expect(reserveCall(store, HOUR_END)).toEqual({ok: true})
  })

  test('rows for past hours are deleted on the next reservation', () => {
    const store = memoryReserveStore()
    reserveCall(store, NOW)
    const oldKey = new Date(NOW - (NOW % HOUR)).toISOString().slice(0, 13)
    expect(store.count(oldKey)).toBe(1)
    reserveCall(store, NOW + 2 * HOUR)
    expect(store.count(oldKey)).toBe(0)
  })

  test('each workstream has its own budget', () => {
    const forge = gate()
    const ember = gate()
    for (let i = 0; i < HOURLY_LIMIT; i++) forge.reserve(NOW)
    expect(forge.reserve(NOW)).toEqual({ok: false, retry_at: NEXT_HOUR_ISO})
    expect(ember.reserve(NOW)).toEqual({ok: true})
  })

  test('the hourly alert is claimed at most once per workstream per hour (AC-31)', async () => {
    let now = NOW
    const relayGate = gate(memoryReserveStore(), () => now)
    const claims = await Promise.all(Array.from({length: 4}, () => relayGate.claimAlert()))
    expect(claims.filter(Boolean)).toHaveLength(1)
    // The hour is the object's own clock: a delayed caller claims the current hour, and no claim, however
    // delayed, can submit a stale hour that would overwrite newer ownership and reopen it.
    now = NOW + 30_000
    expect(relayGate.claimAlert()).toBe(false)
    now = NOW + HOUR
    expect(relayGate.claimAlert()).toBe(true)
    expect(relayGate.claimAlert()).toBe(false)
  })
})
