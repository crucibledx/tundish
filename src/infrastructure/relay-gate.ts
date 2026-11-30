import {DurableObject} from 'cloudflare:workers'

import type {Env} from './env'

export const HOURLY_LIMIT = 50
/** No grant in the last minute of an hour, so no delivery crosses the boundary the budget counts by. */
const REFUSE_WINDOW_MS = 60_000
/** The retry delay for a boundary refusal lands just inside the next hour. */
const BOUNDARY_RETRY_MS = 5_000
const HOUR_MS = 3_600_000

export type ReserveResult = {ok: true} | {ok: false; retry_at: string}

/** The storage the gate logic needs; the Durable Object adapts its SQLite storage to it. */
export type ReserveStore = {
  count(hour: string): number
  increment(hour: string): void
  deleteBefore(hour: string): void
  /** The UTC hour the hourly give-up alert was last claimed for, if any. */
  alertHour(): string | null
  claimAlertHour(hour: string): void
}

const hourOf = (ms: number): {key: string; nextMs: number} => {
  const startMs = Math.floor(ms / HOUR_MS) * HOUR_MS
  return {key: new Date(startMs).toISOString().slice(0, 13), nextMs: startMs + HOUR_MS}
}

/**
 * One reservation, atomic because a Durable Object handles one call at a time (AC-30): under 50 for the current UTC
 * hour it records one, else it refuses with the next hour. Calls in the last 60 seconds are refused with a retry_at
 * 5 seconds into the next hour, so no granted send can arrive in the hour after its grant.
 */
export function reserveCall(store: ReserveStore, nowMs: number): ReserveResult {
  const {key, nextMs} = hourOf(nowMs)
  store.deleteBefore(key)
  if (nowMs >= nextMs - REFUSE_WINDOW_MS) {
    return {ok: false, retry_at: new Date(nextMs + BOUNDARY_RETRY_MS).toISOString()}
  }
  if (store.count(key) >= HOURLY_LIMIT) return {ok: false, retry_at: new Date(nextMs).toISOString()}
  store.increment(key)
  return {ok: true}
}

/**
 * One hourly give-up alert claim, atomic for the same reason as reserve (AC-31): true for the first claim of the
 * hour, false for the rest. Only a later hour may take ownership, so a stale claim can never overwrite a newer one.
 */
export function claimAlertCall(store: ReserveStore, nowMs: number): boolean {
  const {key} = hourOf(nowMs)
  const claimed = store.alertHour()
  if (claimed !== null && key <= claimed) return false
  store.claimAlertHour(key)
  return true
}

/** An in-memory store, for the class's tests (AC-30) and the test double of the binding. */
export function memoryReserveStore(): ReserveStore {
  const hours = new Map<string, number>()
  let alerted: string | null = null
  return {
    count: (hour) => hours.get(hour) ?? 0,
    increment: (hour) => hours.set(hour, (hours.get(hour) ?? 0) + 1),
    deleteBefore: (hour) => {
      for (const key of [...hours.keys()]) if (key < hour) hours.delete(key)
    },
    alertHour: () => alerted,
    claimAlertHour: (hour) => {
      alerted = hour
    },
  }
}

function sqlReserveStore(sql: SqlStorage): ReserveStore {
  sql.exec('CREATE TABLE IF NOT EXISTS reservations (hour TEXT PRIMARY KEY, count INTEGER NOT NULL)')
  sql.exec('CREATE TABLE IF NOT EXISTS alert (id INTEGER PRIMARY KEY CHECK (id = 1), hour TEXT)')
  return {
    count: (hour) => {
      const row = sql.exec<{count: number}>('SELECT count FROM reservations WHERE hour = ?', hour).toArray()[0]
      return row?.count ?? 0
    },
    increment: (hour) => {
      sql.exec(
        'INSERT INTO reservations (hour, count) VALUES (?, 1) ON CONFLICT(hour) DO UPDATE SET count = count + 1',
        hour,
      )
    },
    deleteBefore: (hour) => {
      sql.exec('DELETE FROM reservations WHERE hour < ?', hour)
    },
    alertHour: () => {
      const row = sql.exec<{hour: string}>('SELECT hour FROM alert WHERE id = 1').toArray()[0]
      return row?.hour ?? null
    },
    claimAlertHour: (hour) => {
      sql.exec('INSERT INTO alert (id, hour) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET hour = excluded.hour', hour)
    },
  }
}

/**
 * The hourly relay budget, one instance per workstream. Durable Objects must be classes, an exception to the
 * functions-only style. Tests inject an in-memory store; production uses the SQLite storage.
 */
export class RelayGate extends DurableObject<Env> {
  private readonly store: ReserveStore
  private readonly clock: () => number

  constructor(ctx: DurableObjectState, env: Env, store?: ReserveStore, clock: () => number = () => Date.now()) {
    super(ctx, env)
    this.store = store ?? sqlReserveStore(ctx.storage.sql)
    this.clock = clock
  }

  reserve(nowMs: number): ReserveResult {
    return reserveCall(this.store, nowMs)
  }

  /** Claims the current hour on the object's own clock: no caller, delayed or not, can submit a stale hour. */
  claimAlert(): boolean {
    return claimAlertCall(this.store, this.clock())
  }
}
