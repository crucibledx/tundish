import type {ConfigResult} from '@domain/config'
import {bearerMatches} from '@infrastructure/bearer'
import {type InboxEntry, type InboxStore, validInboxId} from '@infrastructure/inbox-store'

export type InboxResponse =
  | {status: 200; body: {ok: true; entries: InboxEntry[]}}
  | {status: 400; body: {ok: false; error: 'invalid_since'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 500; body: {ok: false; error: 'list_failed'}}
  | {status: 503; body: {ok: false; error: string}}

export type InboxDeps = {config: ConfigResult; inbox: InboxStore}

/**
 * `GET /inbox?since=`: routed envelopes waiting for the fast-lane runner, oldest first. The token is only
 * compared, never logged; a KV failure answers 500 rather than a partial batch the runner would cursor past.
 */
export async function readInbox(
  request: {authorization: string | null; since: string | null},
  {config, inbox}: InboxDeps,
): Promise<InboxResponse> {
  if (!config.ok) return {status: 503, body: {ok: false, error: `${config.invalid} is invalid`}}
  if (!bearerMatches(request.authorization, config.config.bridgeToken)) {
    return {status: 401, body: {ok: false, error: 'unauthorized'}}
  }
  const since = request.since ?? undefined
  if (since !== undefined && !validInboxId(since)) return {status: 400, body: {ok: false, error: 'invalid_since'}}
  try {
    // A caught-up poller costs one KV read, not a list: 15 s polls would otherwise exhaust the free
    // plan's 1,000 daily list operations by mid-morning.
    if (since !== undefined) {
      const latest = await inbox.latest()
      if (latest === null || latest <= since) return {status: 200, body: {ok: true, entries: []}}
    }
    return {status: 200, body: {ok: true, entries: await inbox.list(since)}}
  } catch {
    return {status: 500, body: {ok: false, error: 'list_failed'}}
  }
}
