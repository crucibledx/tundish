import type {BridgeConfig} from '@domain/config'
import {type Envelope, relayEnvelope} from '@domain/envelope'
import {NOTICES, RELAY_ACCEPTED_REACTION} from '@domain/notices'
import type {RouteDecision} from '@domain/route'
import type {HumanMessage} from '@domain/slack-event'
import type {Workstream} from '@domain/workstreams'
import type {RelayGateClient} from '@infrastructure/gate-client'
import type {InboxStore} from '@infrastructure/inbox-store'
import {type Decision, OUTCOMES} from '@infrastructure/logging'
import type {PendingStore} from '@infrastructure/pending-store'
import {postRelay} from '@infrastructure/relay-client'
import type {SlackClient} from '@infrastructure/slack-client'

export type DeliveryTiming = {
  /** One relay attempt times out after this. */
  attemptTimeoutMs: number
  /** Waits before the retries, in order (2 s and 6 s). */
  retryDelaysMs: number[]
  /**
   * A retry is skipped when its attempt plus the finalization (the pending write and the D2 notice, whose Slack
   * call times out after 3 s) could not finish within this of the response (20 s, AC-29).
   */
  deadlineMs: number
  /** A kept pending entry is retried no sooner than this (the next cron run). */
  retryPendingMs: number
  /** A pending entry is given up this long after it was first stored (1 hour). */
  pendingDeadlineMs: number
  /** After delivery, the worker waits at most this long for the best-effort inbox pickup copy (2 s). */
  inboxTapBudgetMs: number
}

export const DEFAULT_TIMING: DeliveryTiming = {
  attemptTimeoutMs: 5_000,
  retryDelaysMs: [2_000, 6_000],
  deadlineMs: 20_000,
  retryPendingMs: 10 * 60_000,
  pendingDeadlineMs: 60 * 60_000,
  inboxTapBudgetMs: 2_000,
}

export type DeliveryDeps = {
  config: BridgeConfig
  /** The alert throttle keys live next to the records. */
  kv: KVNamespace
  gate: RelayGateClient
  inbox: InboxStore
  pending: PendingStore
  slack: SlackClient
  fetch: typeof fetch
  sleep: (ms: number) => Promise<void>
  now: () => number
  log: (decision: Decision) => void
}

type LogFields = Pick<Decision, 'event_id' | 'channel' | 'ts' | 'ws' | 'via'>

/** Room the last retry leaves for the pending write and the D2 notice (a Slack call times out after 3 s). */
const FINALIZE_MS = 4_000
/** Room a retry leaves for its reservation; the gate call fails closed after 2 s. */
const RESERVE_MS = 2_500

const inMs = (deps: DeliveryDeps, ms: number): string => new Date(deps.now() + ms).toISOString()

/** A failing Slack call is logged, not retried, and never affects delivery (AC-32). */
async function notice(deps: DeliveryDeps, fields: LogFields, post: () => Promise<unknown>): Promise<void> {
  try {
    await post()
  } catch {
    deps.log({...fields, outcome: OUTCOMES.FAILED})
  }
}

/**
 * The D1 ack for a reply, and the "not connected" note; both only after a 2xx (AC-32). A top-level message is
 * acked when it is routed (the instant ack in handle-slack-event), so a 2xx adds nothing for it.
 */
export async function ack(
  deps: DeliveryDeps,
  envelope: Envelope,
  via: string,
  unconnected: Workstream | undefined,
): Promise<void> {
  const fields: LogFields = {channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, via}
  if (envelope.kind !== 'top') {
    await notice(deps, fields, () => deps.slack.addReaction(envelope.channel, envelope.ts, RELAY_ACCEPTED_REACTION))
  }
  if (unconnected !== undefined) {
    await notice(deps, fields, () =>
      deps.slack.postMessage(envelope.channel, NOTICES.notConnected(unconnected, envelope.ws), envelope.thread_ts),
    )
  }
}

/**
 * At most one alert per workstream per UTC hour, in the first channel mapped to root (D2). The claim is atomic in
 * the per-workstream relay gate; the spec-prescribed KV marker stays as the record of the alert, so its write is
 * best-effort and never decides whether the alert posts.
 */
export async function alertGiveUps(deps: DeliveryDeps, counts: ReadonlyMap<Workstream, number>): Promise<void> {
  const rootChannel = Object.entries(deps.config.channelMap).find(([, ws]) => ws === 'root')?.[0]
  if (rootChannel === undefined) return
  const hour = new Date(deps.now()).toISOString().slice(0, 13)
  const secondsLeft = Math.floor(3_600_000 - (deps.now() % 3_600_000)) / 1_000 + 60
  for (const [ws, count] of counts) {
    let claimed
    try {
      claimed = await deps.gate.claimAlert(ws)
    } catch {
      deps.log({channel: rootChannel, ws, outcome: OUTCOMES.KV_LIMIT})
      continue
    }
    if (!claimed) continue
    try {
      await deps.kv.put(`alerted:${ws}:${hour}`, '1', {expirationTtl: secondsLeft})
    } catch {
      deps.log({channel: rootChannel, ws, outcome: OUTCOMES.KV_LIMIT})
    }
    await notice(deps, {channel: rootChannel, ws}, () => deps.slack.postMessage(rootChannel, NOTICES.alert(count, ws)))
  }
}

/**
 * A pending entry stored before the instant ack existed owes it on the first successful retry; entries stored
 * since carry the marker and are skipped, so a top-level message is never acked twice (D1).
 */
export async function legacyInstantAck(
  deps: DeliveryDeps,
  envelope: Envelope,
  via: string,
  attempted: boolean | undefined,
): Promise<void> {
  if (envelope.kind !== 'top' || attempted === true) return
  const fields: LogFields = {channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, via}
  await notice(deps, fields, () =>
    deps.slack.postMessage(envelope.channel, NOTICES.instantAck(envelope.ws), envelope.thread_ts),
  )
}

/** The give-up notice; the caller deletes the pending entry and posts the alert. */
export async function giveUp(deps: DeliveryDeps, envelope: Envelope, via?: string): Promise<void> {
  const fields: LogFields = {channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, via}
  await notice(deps, fields, () =>
    deps.slack.postMessage(envelope.channel, NOTICES.giveUp(envelope.ws), envelope.thread_ts),
  )
  deps.log({...fields, outcome: OUTCOMES.FAILED})
}

/** First store as pending: the D2 "retrying" notice, or the hold notice for a budget hold. */
async function holdAsPending(
  deps: DeliveryDeps,
  envelope: Envelope,
  via: string,
  unconnected: Workstream | undefined,
  attempts: number,
  notBefore: string,
  hold: {retryAt: string} | undefined,
  timing: DeliveryTiming,
): Promise<'pending' | 'failed'> {
  const fields: LogFields = {channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, via}
  try {
    await deps.pending.put(envelope.channel, envelope.ts, {
      envelope,
      attempts,
      not_before: notBefore,
      deadline: inMs(deps, timing.pendingDeadlineMs),
      unconnected,
      instant_ack_attempted: envelope.kind === 'top',
    })
  } catch {
    deps.log({...fields, outcome: OUTCOMES.KV_LIMIT})
    await giveUp(deps, envelope, via)
    await alertGiveUps(deps, new Map([[envelope.ws, 1]]))
    return 'failed'
  }
  deps.log({...fields, outcome: OUTCOMES.PENDING})
  const text = hold === undefined ? NOTICES.retrying(envelope.ws) : NOTICES.hold(envelope.ws, hold.retryAt)
  await notice(deps, fields, () => deps.slack.postMessage(envelope.channel, text, envelope.thread_ts))
  return 'pending'
}

function relayTarget(deps: DeliveryDeps, ws: Workstream): {url: string; secret: string} | undefined {
  const url = deps.config.relayUrls[ws]
  const secret = deps.config.relaySecrets[ws]
  return url === undefined || secret === undefined ? undefined : {url, secret}
}

/**
 * The request path: every attempt reserves first (an unsuccessful response does not prove the relay missed the
 * request, so each arrival counts against the hourly budget, AC-30), POSTs with the 2 s and 6 s retries inside the
 * 20 s deadline, acks on 2xx, holds as pending for transient failures, refusals and gate outages, and gives up with
 * the notice and alert on permanent responses.
 */
export async function deliverEnvelope(
  deps: DeliveryDeps,
  envelope: Envelope,
  via: string,
  unconnected: Workstream | undefined,
  timing: DeliveryTiming = DEFAULT_TIMING,
  eventId?: string,
  /** The response budget measured from the start of deliver, so users.info and the gate call count too. */
  deadlineAt?: number,
): Promise<'delivered' | 'pending' | 'failed'> {
  const fields: LogFields = {event_id: eventId, channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, via}
  const target = relayTarget(deps, envelope.ws)
  if (target === undefined) {
    await giveUp(deps, envelope, via)
    await alertGiveUps(deps, new Map([[envelope.ws, 1]]))
    return 'failed'
  }

  const body = JSON.stringify(envelope)
  const deadline = deadlineAt ?? deps.now() + timing.deadlineMs
  for (let attempt = 0; ; attempt++) {
    let reserved
    try {
      reserved = await deps.gate.reserve(envelope.ws, deps.now())
    } catch {
      deps.log({...fields, outcome: OUTCOMES.KV_LIMIT})
      return holdAsPending(
        deps,
        envelope,
        via,
        unconnected,
        attempt,
        inMs(deps, timing.retryPendingMs),
        undefined,
        timing,
      )
    }
    if (!reserved.ok) {
      return holdAsPending(
        deps,
        envelope,
        via,
        unconnected,
        attempt,
        reserved.retry_at,
        {retryAt: reserved.retry_at},
        timing,
      )
    }
    const result = await postRelay(deps.fetch, target.url, target.secret, body, timing.attemptTimeoutMs)
    if (result.type === 'accepted') {
      deps.log({...fields, outcome: OUTCOMES.DELIVERED, status: result.status})
      await ack(deps, envelope, via, unconnected)
      return 'delivered'
    }
    if (result.type === 'permanent') {
      deps.log({...fields, outcome: OUTCOMES.FAILED, status: result.status})
      await giveUp(deps, envelope, via)
      await alertGiveUps(deps, new Map([[envelope.ws, 1]]))
      return 'failed'
    }
    const delay = result.type === 'ratelimited' ? undefined : timing.retryDelaysMs[attempt]
    if (delay === undefined || deps.now() + delay + RESERVE_MS + timing.attemptTimeoutMs + FINALIZE_MS > deadline) {
      return holdAsPending(
        deps,
        envelope,
        via,
        unconnected,
        attempt + 1,
        inMs(deps, timing.retryPendingMs),
        undefined,
        timing,
      )
    }
    await deps.sleep(delay)
  }
}

/** From the events path: build the envelope (user name and all) and deliver it (AC-27, AC-33). */
export async function deliver(
  deps: DeliveryDeps,
  message: HumanMessage,
  decision: RouteDecision,
  eventId?: string,
  timing: DeliveryTiming = DEFAULT_TIMING,
): Promise<'delivered' | 'pending' | 'failed'> {
  const deadlineAt = deps.now() + timing.deadlineMs
  const fields: LogFields = {
    event_id: eventId,
    channel: message.channel,
    ts: message.ts,
    ws: decision.ws,
    via: decision.via,
  }
  const userName = await deps.slack.userName(message.user, () => deps.log({...fields, outcome: OUTCOMES.FAILED}))
  const envelope = relayEnvelope(message, {ws: decision.ws, kind: decision.kind}, userName)
  // The fast-lane inbox taps every routed envelope; the InboxQueue object allocates the entry id, so
  // a concurrent delivery can never write an id behind the runner's cursor. The write runs alongside
  // delivery and gets its own small budget after it, so a stalled store can never delay the relay or
  // eat the delivery deadline; a failed or stalled write is logged once, never delivered late or twice.
  const tap: Promise<'put' | 'put_failed'> = deps.inbox.put(envelope.channel, envelope.ts, envelope).then(
    () => 'put' as const,
    () => 'put_failed' as const,
  )
  const result = await deliverEnvelope(deps, envelope, decision.via, decision.unconnected, timing, eventId, deadlineAt)
  // A plain timeout, not deps.sleep: the tap budget is not delivery deadline math, so tests must not
  // see it in the recorded retry sleeps.
  const settled = await Promise.race([
    tap,
    new Promise<'tap_budget'>((resolve) => setTimeout(() => resolve('tap_budget'), timing.inboxTapBudgetMs)),
  ])
  if (settled !== 'put') deps.log({...fields, outcome: OUTCOMES.KV_LIMIT})
  return result
}
