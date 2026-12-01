import {DurableObject} from 'cloudflare:workers'

import type {Envelope} from '@domain/envelope'

import type {Env} from './env'
import {INBOX_PAGE_SIZE, INBOX_TTL_SECONDS, type InboxEntry, inboxId, inboxMessage} from './inbox-store'

/**
 * The rows behind the inbox; the Durable Object adapts its SQLite storage to this, tests use the
 * in-memory one. A single object serializes every call, so a list never skips a written entry and
 * there is no shared key for concurrent writers to contend on (unlike the KV inbox this replaced).
 */
export type InboxRows = {
  upsert(id: string, envelope: string, createdMs: number): void
  after(since: string | undefined, limit: number): {id: string; envelope: string}[]
  remove(id: string): void
  /** Drops entries and noted instant acks older than createdMs. */
  removeBefore(createdMs: number): void
  /** The largest id stored; the high-water mark putCall allocates from. */
  maxId(): string | undefined
  /** The ts of the bridge's instant ack for a message, keyed `<channel>:<ts>`. */
  noteAck(key: string, ackTs: string, createdMs: number): void
  /** Removes and returns a noted instant-ack ts. */
  takeAck(key: string): string | undefined
}

/**
 * Allocates the entry id inside the object. Callers race their writes in from concurrent requests, so
 * an id taken from a caller's clock could land after a later id was already listed and acked, and the
 * runner's cursor would hide it forever. Allocating here, where every call is serialized, keeps the
 * id order identical to the insertion order; the id's 13-digit prefix stays the (allocation) time the
 * expiry sweep reads back.
 */
export function putCall(rows: InboxRows, channel: string, ts: string, envelope: string, nowMs: number): string {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000)
  const top = rows.maxId()
  let ms = nowMs
  if (top !== undefined && inboxId(ms, channel, ts) <= top) ms = Number(top.slice(0, top.indexOf(':'))) + 1
  const id = inboxId(ms, channel, ts)
  rows.upsert(id, envelope, ms)
  return id
}

export function listCall(rows: InboxRows, since: string | undefined, nowMs: number): InboxEntry[] {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000)
  return rows.after(since, INBOX_PAGE_SIZE).map((row) => ({id: row.id, envelope: JSON.parse(row.envelope) as Envelope}))
}

/** Remembers where the instant ack of a top-level message landed, for the pickup reaction (see ackCall). */
export function noteAckCall(rows: InboxRows, channel: string, ts: string, ackTs: string, nowMs: number): void {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000)
  rows.noteAck(`${channel}:${ts}`, ackTs, nowMs)
}

/**
 * Deletes the entry and hands back the instant-ack ts noted for its message, if any. The ts is consumed with the
 * entry, so a retried ack never reacts twice.
 */
export function ackCall(rows: InboxRows, id: string): string | undefined {
  rows.remove(id)
  const {channel, ts} = inboxMessage(id)
  return rows.takeAck(`${channel}:${ts}`)
}

/** An in-memory store, for the class's tests and the test double of the binding. */
export function memoryInboxRows(): InboxRows {
  const entries = new Map<string, {envelope: string; createdMs: number}>()
  const acks = new Map<string, {ackTs: string; createdMs: number}>()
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
    removeBefore: (createdMs) => {
      for (const [id, entry] of [...entries]) if (entry.createdMs < createdMs) entries.delete(id)
      for (const [key, ack] of [...acks]) if (ack.createdMs < createdMs) acks.delete(key)
    },
    // The high-water mark outlives the entries: an acked or swept id must still bound allocation.
    maxId: () => high,
    noteAck: (key, ackTs, createdMs) => {
      acks.set(key, {ackTs, createdMs})
    },
    takeAck: (key) => {
      const ackTs = acks.get(key)?.ackTs
      acks.delete(key)
      return ackTs
    },
  }
}

function sqlInboxRows(sql: SqlStorage): InboxRows {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, created_ms INTEGER NOT NULL)',
  )
  sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  sql.exec(
    'CREATE TABLE IF NOT EXISTS instant_acks (key TEXT PRIMARY KEY, ack_ts TEXT NOT NULL, created_ms INTEGER NOT NULL)',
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
    removeBefore: (createdMs) => {
      sql.exec('DELETE FROM entries WHERE created_ms < ?', createdMs)
      sql.exec('DELETE FROM instant_acks WHERE created_ms < ?', createdMs)
    },
    maxId: () => sql.exec<{value: string}>("SELECT value FROM meta WHERE key = 'max_id'").toArray()[0]?.value,
    noteAck: (key, ackTs, createdMs) => {
      sql.exec(
        'INSERT INTO instant_acks (key, ack_ts, created_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ack_ts = excluded.ack_ts, created_ms = excluded.created_ms',
        key,
        ackTs,
        createdMs,
      )
    },
    takeAck: (key) => {
      const ackTs = sql
        .exec<{ack_ts: string}>('SELECT ack_ts FROM instant_acks WHERE key = ?', key)
        .toArray()[0]?.ack_ts
      sql.exec('DELETE FROM instant_acks WHERE key = ?', key)
      return ackTs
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

  noteAck(channel: string, ts: string, ackTs: string): void {
    noteAckCall(this.rows, channel, ts, ackTs, this.clock())
  }

  ack(id: string): string | undefined {
    return ackCall(this.rows, id)
  }
}
