import type {ConfigResult} from '@domain/config'
import {ledgerDayPrefixes, ledgerEntries, type LedgerEntry, parseSince} from '@domain/ledger'
import {bearerMatches} from '@infrastructure/bearer'
import type {LedgerReader} from '@infrastructure/message-store'

export type LedgerResponse =
  | {status: 200; body: {entries: LedgerEntry[]}}
  | {status: 400; body: {ok: false; error: 'invalid_since'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 500; body: {ok: false; error: 'list_failed'}}
  | {status: 503; body: {ok: false; error: string}}

export type LedgerDeps = {
  config: ConfigResult
  reader: LedgerReader
  now?: () => Date
}

/**
 * `GET /ledger?since=`: the message records for the workstreams' usage ledger. The token is only compared, never
 * logged; a KV list failure answers 500 rather than a partial feed a consumer would mirror as complete.
 */
export async function readLedger(
  request: {authorization: string | null; since: string | null},
  {config, reader, now = () => new Date()}: LedgerDeps,
): Promise<LedgerResponse> {
  if (!config.ok) return {status: 503, body: {ok: false, error: `${config.invalid} is invalid`}}
  if (!bearerMatches(request.authorization, config.config.bridgeToken)) {
    return {status: 401, body: {ok: false, error: 'unauthorized'}}
  }
  const since = parseSince(request.since, now())
  if (!since.ok) return {status: 400, body: {ok: false, error: 'invalid_since'}}

  const records = []
  try {
    for (const prefix of ledgerDayPrefixes(since.since, now())) {
      records.push(...(await reader.list(prefix)))
    }
  } catch {
    return {status: 500, body: {ok: false, error: 'list_failed'}}
  }
  return {status: 200, body: {entries: ledgerEntries(records, since.filterMs)}}
}
