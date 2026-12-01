import {DurableObject} from 'cloudflare:workers'

import type {Envelope} from '@domain/envelope'

import type {Env} from './env'
import {
  INBOX_PAGE_SIZE,
  INBOX_TTL_SECONDS,
  type InboxEntry,
  inboxId,
  inboxMessage,
  PICKUP_TTL_SECONDS,
} from './inbox-store'

/**
 * The rows behind the inbox; the Durable Object adapts its SQLite storage to this, tests use the
 * in-memory one. A single object serializes every call, so a list never skips a written entry and
 * there is no shared key for concurrent writers to contend on (unlike the KV inbox this replaced).
 */
export type InboxRows = {
  upsert(id: string, envelope: string, createdMs: number): void
  after(since: string | undefined, limit: number): {id: string; envelope: string}[]
  remove(id: string): void
  /** Drops entries created before entriesMs and pickup states last changed before pickupsMs. */
  removeBefore(entriesMs: number, pickupsMs: number): void
  /** The largest id stored; the high-water mark putCall allocates from. */
  maxId(): string | undefined
  /** One pickup state per message, keyed `<channel>:<ts>`; createdMs is when it last changed. */
  setPickup(key: string, pickup: Pickup, createdMs: number): void
  getPickup(key: string): Pickup | undefined
}

/**
 * A message's pickup reaction: its instant ack noted and waiting for the pickup, the runner's pickup waiting for
 * the instant ack, or reacted (kept until the sweep, so nothing reacts twice).
 */
export type Pickup = {kind: 'ack'; ackTs: string} | {kind: 'picked_up'} | {kind: 'reacted'}

function sweep(rows: InboxRows, nowMs: number): void {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000, nowMs - PICKUP_TTL_SECONDS * 1000)
}

/**
 * Allocates the entry id inside the object. Callers race their writes in from concurrent requests, so
 * an id taken from a caller's clock could land after a later id was already listed and acked, and the
 * runner's cursor would hide it forever. Allocating here, where every call is serialized, keeps the
 * id order identical to the insertion order; the id's 13-digit prefix stays the (allocation) time the
 * expiry sweep reads back.
 */
export function putCall(rows: InboxRows, channel: string, ts: string, envelope: string, nowMs: number): string {
  sweep(rows, nowMs)
  const top = rows.maxId()
  let ms = nowMs
  if (top !== undefined && inboxId(ms, channel, ts) <= top) ms = Number(top.slice(0, top.indexOf(':'))) + 1
  const id = inboxId(ms, channel, ts)
  rows.upsert(id, envelope, ms)
  return id
}

export function listCall(rows: InboxRows, since: string | undefined, nowMs: number): InboxEntry[] {
  sweep(rows, nowMs)
  return rows.after(since, INBOX_PAGE_SIZE).map((row) => ({id: row.id, envelope: JSON.parse(row.envelope) as Envelope}))
}

/**
 * Notes the instant ack of a top-level message, for the pickup reaction (see ackCall). Returns true when the
 * runner's pickup already arrived (the inbox write races the instant ack): the caller then reacts now.
 */
export function noteAckCall(rows: InboxRows, channel: string, ts: string, ackTs: string, nowMs: number): boolean {
  sweep(rows, nowMs)
  const key = `${channel}:${ts}`
  const state = rows.getPickup(key)
  if (state?.kind === 'reacted') return false
  if (state?.kind === 'picked_up') {
    rows.setPickup(key, {kind: 'reacted'}, nowMs)
    return true
  }
  rows.setPickup(key, {kind: 'ack', ackTs}, nowMs)
  return false
}

/** What an ack means for the pickup reaction of the entry's message. */
export type AckOutcome =
  /** React on this instant ack now. */
  | {kind: 'react'; ackTs: string}
  /** Picked up, but no instant ack is noted yet: one noted later reacts itself (noteAckCall). */
  | {kind: 'waiting'}
  /** The message already got its reaction; a retry or a duplicate entry must not add another. */
  | {kind: 'reacted'}
  /** Not a pickup: the entry only leaves the inbox. */
  | {kind: 'cleared'}

/**
 * Deletes the entry and settles its message's pickup. The message's state, not the entry, decides the reaction, and
 * `reacted` is kept until the sweep: retried acks, redeliveries and duplicate entries of one message (a Slack retry
 * past a failed dedupe) all react at most once between them.
 */
export function ackCall(rows: InboxRows, id: string, pickedUp: boolean, nowMs: number): AckOutcome {
  rows.remove(id)
  if (!pickedUp) return {kind: 'cleared'}
  const {channel, ts} = inboxMessage(id)
  const key = `${channel}:${ts}`
  const state = rows.getPickup(key)
  if (state?.kind === 'reacted') return {kind: 'reacted'}
  if (state?.kind === 'ack') {
    rows.setPickup(key, {kind: 'reacted'}, nowMs)
    return {kind: 'react', ackTs: state.ackTs}
  }
  rows.setPickup(key, {kind: 'picked_up'}, nowMs)
  return {kind: 'waiting'}
}

/** An in-memory store, for the class's tests and the test double of the binding. */
export function memoryInboxRows(): InboxRows {
  const entries = new Map<string, {envelope: string; createdMs: number}>()
  const pickups = new Map<string, {pickup: Pickup; createdMs: number}>()
  let high: string | undefined
  return {
    upsert: (id, envelope, createdMs) => {
      entries.set(id, {envelope, createdMs})
      if (high === undefined || id > high) high = id
    },
    after: (since, limit) =>
      [...entries.keys()]
        .sort()
        .filter((id) => since === undefined || id > since)
        .slice(0, limit)
        .map((id) => ({id, envelope: entries.get(id)?.envelope ?? ''})),
    remove: (id) => {
      entries.delete(id)
    },
    removeBefore: (entriesMs, pickupsMs) => {
      for (const [id, entry] of [...entries]) if (entry.createdMs < entriesMs) entries.delete(id)
      for (const [key, row] of [...pickups]) if (row.createdMs < pickupsMs) pickups.delete(key)
    },
    // The high-water mark outlives the entries: an acked or swept id must still bound allocation.
    maxId: () => high,
    setPickup: (key, pickup, createdMs) => {
      pickups.set(key, {pickup, createdMs})
    },
    getPickup: (key) => pickups.get(key)?.pickup,
  }
}

/** The Durable Object's SQLite storage as rows; exported so tests can run it against a real SQLite. */
export function sqlInboxRows(sql: SqlStorage): InboxRows {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, created_ms INTEGER NOT NULL)',
  )
  sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  // ack_ts is set only in the 'ack' state.
  sql.exec(
    'CREATE TABLE IF NOT EXISTS pickups (key TEXT PRIMARY KEY, state TEXT NOT NULL, ack_ts TEXT, created_ms INTEGER NOT NULL)',
  )
  return {
    upsert: (id, envelope, createdMs) => {
      sql.exec(
        'INSERT INTO entries (id, envelope, created_ms) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET envelope = excluded.envelope',
        id,
        envelope,
        createdMs,
      )
      // The high-water mark outlives the entries: an acked or swept id must still bound allocation.
      sql.exec(
        "INSERT INTO meta (key, value) VALUES ('max_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE excluded.value > meta.value",
        id,
      )
    },
    after: (since, limit) =>
      since === undefined
        ? sql
            .exec<{id: string; envelope: string}>('SELECT id, envelope FROM entries ORDER BY id LIMIT ?', limit)
            .toArray()
        : sql
            .exec<{id: string; envelope: string}>(
              'SELECT id, envelope FROM entries WHERE id > ? ORDER BY id LIMIT ?',
              since,
              limit,
            )
            .toArray(),
    remove: (id) => {
      sql.exec('DELETE FROM entries WHERE id = ?', id)
    },
    removeBefore: (entriesMs, pickupsMs) => {
      sql.exec('DELETE FROM entries WHERE created_ms < ?', entriesMs)
      sql.exec('DELETE FROM pickups WHERE created_ms < ?', pickupsMs)
    },
    maxId: () => sql.exec<{value: string}>("SELECT value FROM meta WHERE key = 'max_id'").toArray()[0]?.value,
    setPickup: (key, pickup, createdMs) => {
      sql.exec(
        'INSERT INTO pickups (key, state, ack_ts, created_ms) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state, ack_ts = excluded.ack_ts, created_ms = excluded.created_ms',
        key,
        pickup.kind,
        pickup.kind === 'ack' ? pickup.ackTs : null,
        createdMs,
      )
    },
    getPickup: (key) => {
      const row = sql
        .exec<{state: string; ack_ts: string | null}>('SELECT state, ack_ts FROM pickups WHERE key = ?', key)
        .toArray()[0]
      if (row === undefined) return undefined
      if (row.state === 'ack' && row.ack_ts !== null) return {kind: 'ack', ackTs: row.ack_ts}
      if (row.state === 'picked_up') return {kind: 'picked_up'}
      if (row.state === 'reacted') return {kind: 'reacted'}
      return undefined
    },
  }
}

/**
 * The fast-lane inbox, one instance for the whole bridge. Durable Objects must be classes, an
 * exception to the functions-only style. Tests inject in-memory rows; production uses SQLite.
 */
export class InboxQueue extends DurableObject<Env> {
  private readonly rows: InboxRows
  private readonly clock: () => number

  constructor(ctx: DurableObjectState, env: Env, rows?: InboxRows, clock: () => number = () => Date.now()) {
    super(ctx, env)
    this.rows = rows ?? sqlInboxRows(ctx.storage.sql)
    this.clock = clock
  }

  put(channel: string, ts: string, envelope: string): string {
    return putCall(this.rows, channel, ts, envelope, this.clock())
  }

  list(since: string | undefined): InboxEntry[] {
    return listCall(this.rows, since, this.clock())
  }

  noteAck(channel: string, ts: string, ackTs: string): boolean {
    return noteAckCall(this.rows, channel, ts, ackTs, this.clock())
  }

  ack(id: string, pickedUp: boolean): AckOutcome {
    return ackCall(this.rows, id, pickedUp, this.clock())
  }
}
