import {z} from 'zod'

import type {ConfigResult} from '@domain/config'
import {type Workstream, WORKSTREAMS} from '@domain/workstreams'
import {bearerToken, constantTimeEqual} from '@infrastructure/auth'
import type {ThreadMap} from '@infrastructure/thread-map'

const claimBody = z.object({
  channel: z.string().regex(/^[CG][A-Z0-9]+$/),
  thread_ts: z.string().regex(/^\d+\.\d+$/),
  ws: z.enum(WORKSTREAMS),
})

export type ClaimDeps = {config: ConfigResult; threads: ThreadMap}

export type ClaimResponse =
  | {status: 200; body: {ok: true; channel: string; thread_ts: string; ws: Workstream; previous: Workstream | null}}
  | {status: 400; body: {ok: false; error: 'invalid_body' | 'unbridged_channel' | 'not_connected'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 503; body: {ok: false; error: string}}

/**
 * Claims a thread for a workstream (AC-26). The CLI calls this with the bridge token; the last claim wins and resets
 * the TTL. Nothing is posted to Slack: the claimer announces itself.
 */
export async function claimThread(
  bodyText: string | undefined,
  authorization: string | null,
  {config, threads}: ClaimDeps,
): Promise<ClaimResponse> {
  if (!config.ok) return {status: 503, body: {ok: false, error: `${config.invalid} is invalid`}}
  const {channelMap, relayUrls, bridgeToken} = config.config

  const token = bearerToken(authorization)
  if (token === undefined || !(await constantTimeEqual(token, bridgeToken))) {
    return {status: 401, body: {ok: false, error: 'unauthorized'}}
  }

  let raw: unknown
  try {
    raw = JSON.parse(bodyText ?? '')
  } catch {
    return {status: 400, body: {ok: false, error: 'invalid_body'}}
  }
  const body = claimBody.safeParse(raw)
  if (!body.success) return {status: 400, body: {ok: false, error: 'invalid_body'}}
  const {channel, thread_ts, ws} = body.data

  if (!Object.hasOwn(channelMap, channel)) return {status: 400, body: {ok: false, error: 'unbridged_channel'}}
  if (!Object.hasOwn(relayUrls, ws)) return {status: 400, body: {ok: false, error: 'not_connected'}}

  try {
    const previous = await threads.claim(channel, thread_ts, ws)
    return {status: 200, body: {ok: true, channel, thread_ts, ws, previous}}
  } catch {
    return {status: 503, body: {ok: false, error: 'kv_unavailable'}}
  }
}
