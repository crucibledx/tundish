import {DurableObject} from 'cloudflare:workers'

import type {Envelope} from '@domain/envelope'

import type {Env} from './env'
import {INBOX_PAGE_SIZE, INBOX_TTL_SECONDS, type InboxEntry} from './inbox-store'

/**
 * The rows behind the inbox; the Durable Object adapts its SQLite storage to this, tests use the
 * in-memory one. A single object serializes every call, so a list never skips a written entry and
 * there is no shared key for concurrent writers to contend on (unlike the KV inbox this replaced).
 */
export type InboxRows = {
  upsert(id: string, envelope: string, createdMs: number): void
  after(since: string | undefined, limit: number): {id: string; envelope: string}[]
  remove(id: string): void
  removeBefore(createdMs: number): void
}

/** The arrival time is the id's 13-digit prefix, so expiry needs no separate clock at write time. */
const createdMsOf = (id: string): number => Number(id.slice(0, id.indexOf(':')))

export function putCall(rows: InboxRows, id: string, envelope: string, nowMs: number): void {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000)
  rows.upsert(id, envelope, createdMsOf(id))
}

export function listCall(rows: InboxRows, since: string | undefined, nowMs: number): InboxEntry[] {
  rows.removeBefore(nowMs - INBOX_TTL_SECONDS * 1000)
  return rows.after(since, INBOX_PAGE_SIZE).map((row) => ({id: row.id, envelope: JSON.parse(row.envelope) as Envelope}))
}

export function ackCall(rows: InboxRows, id: string): void {
  rows.remove(id)
}

/** An in-memory store, for the class's tests and the test double of the binding. */
export function memoryInboxRows(): InboxRows {
  const entries = new Map<string, {envelope: string; createdMs: number}>()
  return {
    upsert: (id, envelope, createdMs) => entries.set(id, {envelope, createdMs}),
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
    },
  }
}

function sqlInboxRows(sql: SqlStorage): InboxRows {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, created_ms INTEGER NOT NULL)',
  )
  return {
    upsert: (id, envelope, createdMs) => {
      sql.exec(
        'INSERT INTO entries (id, envelope, created_ms) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET envelope = excluded.envelope',
        id,
        envelope,
        createdMs,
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

  put(id: string, envelope: string): void {
    putCall(this.rows, id, envelope, this.clock())
  }

  list(since: string | undefined): InboxEntry[] {
    return listCall(this.rows, since, this.clock())
  }

  ack(id: string): void {
    ackCall(this.rows, id)
  }
}
