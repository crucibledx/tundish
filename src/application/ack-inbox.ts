import {z} from 'zod'

import type {BridgeConfig, ConfigResult} from '@domain/config'
import {PICKED_UP_REACTION} from '@domain/notices'
import {bearerMatches} from '@infrastructure/bearer'
import type {AckOutcome} from '@infrastructure/inbox-queue'
import {inboxMessage, type InboxStore, validInboxId} from '@infrastructure/inbox-store'
import {type Decision, OUTCOMES} from '@infrastructure/logging'
import type {SlackClient} from '@infrastructure/slack-client'

const ackBody = z.object({id: z.string().refine(validInboxId), picked_up: z.boolean().optional()})

/**
 * A thread reply has no instant ack, a top-level one may have failed, or it is not noted yet (it then reacts itself
 * when it is). Not a Slack event filter reason (IGNORE_REASONS), so it lives with the one handler that logs it.
 */
const NO_INSTANT_ACK = 'ignored:no_instant_ack'

export type AckResponse =
  | {status: 200; body: {ok: true}}
  | {status: 400; body: {ok: false; error: 'invalid_body'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 500; body: {ok: false; error: 'delete_failed'}}
  | {status: 503; body: {ok: false; error: string}}

export type AckDeps = {
  config: ConfigResult
  inbox: InboxStore
  /** Builds the Slack client once the config is known valid. */
  slack: (config: BridgeConfig) => SlackClient
  waitUntil: (promise: Promise<unknown>) => void
  log: (decision: Decision) => void
}

/**
 * `POST /inbox/ack {id, picked_up?}`: the runner is done with the entry, so it leaves the inbox. Idempotent — acking
 * an unknown or expired id is a 200, so a retry after a crash never errors. With `picked_up: true` (the runner's run
 * for it finished cleanly) the message's instant ack gets the pickup reaction, after the response: a missing instant
 * ack is logged and skipped (a late one reacts when it is noted), a failed reaction is logged, and neither affects the
 * ack.
 */
export async function ackInbox(
  bodyText: string | undefined,
  authorization: string | null,
  {config, inbox, slack, waitUntil, log}: AckDeps,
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
  let outcome: AckOutcome
  try {
    outcome = await inbox.ack(body.data.id, body.data.picked_up === true)
  } catch {
    return {status: 500, body: {ok: false, error: 'delete_failed'}}
  }
  markPickedUp(body.data.id, outcome, slack(config.config), waitUntil, log)
  return {status: 200, body: {ok: true}}
}

function markPickedUp(
  id: string,
  outcome: AckOutcome,
  slack: SlackClient,
  waitUntil: AckDeps['waitUntil'],
  log: AckDeps['log'],
): void {
  const {channel, ts} = inboxMessage(id)
  if (outcome.kind === 'waiting') log({channel, ts, outcome: NO_INSTANT_ACK})
  if (outcome.kind !== 'react') return
  waitUntil(
    slack.addReaction(channel, outcome.ackTs, PICKED_UP_REACTION).catch(() => {
      log({channel, ts, outcome: OUTCOMES.FAILED})
    }),
  )
}
