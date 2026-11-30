import {z} from 'zod'

import type {ConfigResult} from '@domain/config'
import {bearerMatches} from '@infrastructure/bearer'
import {type InboxStore, validInboxId} from '@infrastructure/inbox-store'

const ackBody = z.object({id: z.string().refine(validInboxId)})

export type AckResponse =
  | {status: 200; body: {ok: true}}
  | {status: 400; body: {ok: false; error: 'invalid_body'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 500; body: {ok: false; error: 'delete_failed'}}
  | {status: 503; body: {ok: false; error: string}}

export type AckDeps = {config: ConfigResult; inbox: InboxStore}

/**
 * `POST /inbox/ack {id}`: the runner picked the entry up, so it leaves the inbox. Idempotent — acking an unknown
 * or expired id is a 200, so a retry after a crash never errors.
 */
export async function ackInbox(
  bodyText: string | undefined,
  authorization: string | null,
  {config, inbox}: AckDeps,
): Promise<AckResponse> {
  if (!config.ok) return {status: 503, body: {ok: false, error: `${config.invalid} is invalid`}}
  if (!bearerMatches(authorization, config.config.bridgeToken)) {
    return {status: 401, body: {ok: false, error: 'unauthorized'}}
  }
  let raw: unknown
  try {
    raw = JSON.parse(bodyText ?? '')
  } catch {
    return {status: 400, body: {ok: false, error: 'invalid_body'}}
  }
  const body = ackBody.safeParse(raw)
  if (!body.success) return {status: 400, body: {ok: false, error: 'invalid_body'}}
  try {
    await inbox.delete(body.data.id)
    return {status: 200, body: {ok: true}}
  } catch {
    return {status: 500, body: {ok: false, error: 'delete_failed'}}
  }
}
