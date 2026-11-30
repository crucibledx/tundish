import {z} from 'zod'

import type {Workstream} from './workstreams'
import {WORKSTREAMS} from './workstreams'

/** A `since` older than this is rejected: consumers poll daily, and KV keeps records for 35 days. */
export const LEDGER_SINCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

const sinceSchema = z.iso.datetime()

export type SinceResult = {ok: true; since: Date; filterMs: number} | {ok: false}

const FRACTION = /\.(\d+)Z$/

/** `Date` truncates to milliseconds; this is whether the accepted fraction carries sub-millisecond digits. */
function hasSubMillisecond(raw: string): boolean {
  const fraction = FRACTION.exec(raw)?.[1] ?? ''
  return fraction
    .slice(3)
    .split('')
    .some((digit) => digit !== '0')
}

/**
 * `since` must be ISO 8601 UTC (fractional seconds accepted at any precision), not in the future, at most 7 days
 * old. `filterMs` is the exact cutoff for record comparisons: the millisecond-truncated time, rounded up when
 * sub-millisecond digits remain, so a record at the same second as a fractional `since` is correctly excluded.
 */
export function parseSince(raw: string | null, now: Date): SinceResult {
  if (raw === null) return {ok: false}
  const parsed = sinceSchema.safeParse(raw)
  if (!parsed.success) return {ok: false}
  const truncated = new Date(parsed.data).getTime()
  const filterMs = truncated + (hasSubMillisecond(raw) ? 1 : 0)
  if (filterMs > now.getTime()) return {ok: false}
  if (now.getTime() - truncated > LEDGER_SINCE_MAX_AGE_MS) return {ok: false}
  return {ok: true, since: new Date(truncated), filterMs}
}

const DAY_MS = 24 * 60 * 60 * 1000

const utcDay = (date: Date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())

/**
 * The `msg:<date>:` prefixes to list, one per UTC day from the since date to today, so a normal poll is one list
 * call (two across midnight).
 */
export function ledgerDayPrefixes(since: Date, now: Date): string[] {
  const prefixes: string[] = []
  for (let day = utcDay(since); day <= utcDay(now); day += DAY_MS) {
    prefixes.push(`msg:${new Date(day).toISOString().slice(0, 10)}:`)
  }
  return prefixes
}

/**
 * Message record metadata as stored; `ws` and `via` are absent on records written before routing shipped. `at`
 * is the canonical second-resolution UTC timestamp, so malformed, fractional or offset values fail the schema and
 * the record is skipped rather than compared as `NaN` or sorted lexically.
 */
const storedLine = z.object({
  at: z.iso.datetime({precision: 0}),
  event: z.enum(['route', 'reply']),
  id: z.string(),
  channel: z.string(),
  ts: z.string(),
  thread_ts: z.string(),
  user: z.string(),
  ws: z.enum(WORKSTREAMS).optional(),
  via: z.string().optional(),
})

/** A line `GET /ledger` returns: a stored record routing stamped with a workstream. No text, no user name. */
export type LedgerEntry = {
  at: string
  event: 'route' | 'reply'
  id: string
  channel: string
  ts: string
  thread_ts: string
  user: string
  ws: Workstream
  via?: string
}

/**
 * The lines with `at >= since`, sorted by `at` then `id`; records without `ws` are skipped. `at` compares by time,
 * not lexically: its string has no fraction, so a fractional `since` still excludes that second's earlier records.
 */
export function ledgerEntries(records: {key: string; metadata: unknown}[], filterMs: number): LedgerEntry[] {
  const entries: LedgerEntry[] = []
  for (const record of records) {
    const parsed = storedLine.safeParse(record.metadata)
    if (!parsed.success || parsed.data.ws === undefined) continue
    if (new Date(parsed.data.at).getTime() < filterMs) continue
    entries.push(parsed.data as LedgerEntry)
  }
  return entries.sort((a, b) => (a.at === b.at ? compare(a.id, b.id) : compare(a.at, b.at)))
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
