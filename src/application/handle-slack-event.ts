import type {BridgeConfig, ConfigResult} from '@domain/config'
import {messageRecord, recordKey} from '@domain/message-record'
import {NOTICES, PICKED_UP_REACTION} from '@domain/notices'
import {channelRoute, route, type RouteDecision} from '@domain/route'
import {
  filterMessage,
  type HumanMessage,
  IGNORE_REASONS,
  MESSAGE_KINDS,
  messageKind,
  type MessagePayload,
  parseSlackPayload,
} from '@domain/slack-event'
import type {Workstream} from '@domain/workstreams'
import {deliver, type DeliveryDeps} from '@application/deliver'
import {type Decision, OUTCOMES} from '@infrastructure/logging'
import type {MessageStore} from '@infrastructure/message-store'
import {type SignedRequest, verifySlackSignature} from '@infrastructure/slack-signature'
import type {ThreadMap} from '@infrastructure/thread-map'

export type SlackEventResponse =
  {status: 200; body: {ok: true} | {challenge: string}} | {status: 401; body: {ok: false; error: 'invalid_signature'}}

export type SlackEventDeps = {
  config: ConfigResult
  store: MessageStore
  threads: ThreadMap
  /** Builds the delivery clients once the config is known valid. */
  delivery: (config: BridgeConfig) => DeliveryDeps
  waitUntil: (promise: Promise<unknown>) => void
  log: (decision: Decision) => void
}

// Anything but a 2xx makes Slack retry and eventually disable the app, so every outcome after the signature is 200.
const OK = {status: 200, body: {ok: true}} as const
const UNAUTHORIZED = {status: 401, body: {ok: false, error: 'invalid_signature'}} as const

const decoder = new TextDecoder()

type LogFields = Pick<Decision, 'event_id' | 'channel' | 'ts'>

export async function handleSlackEvent(request: SignedRequest, deps: SlackEventDeps): Promise<SlackEventResponse> {
  const {config, log} = deps
  // Without a valid config there may be no signing secret, so unsigned requests also log config_invalid until it is fixed.
  if (!config.ok) {
    log({outcome: OUTCOMES.CONFIG_INVALID})
    return OK
  }
  if (!(await verifySlackSignature(config.config.slackSigningSecret, request))) return UNAUTHORIZED

  const payload = parseSlackPayload(decoder.decode(request.body))
  if (payload.type === 'url_verification') return {status: 200, body: {challenge: payload.challenge}}
  if (payload.type === 'invalid') {
    log({outcome: OUTCOMES.BAD_PAYLOAD})
    return OK
  }
  if (payload.type === 'other') {
    log({outcome: `ignored:${IGNORE_REASONS.EVENT}`, event_id: payload.eventId})
    return OK
  }
  await recordMessage(payload, config.config, deps, deps.delivery(config.config))
  return OK
}

/** The thread root a reply's claim lives under. Slack always sets thread_ts on a broadcast, but `ts` is the fallback. */
function threadRoot(message: HumanMessage): string {
  return message.thread_ts ?? message.ts
}

/**
 * A reply's claim, told apart from a failed read: an unclaimed thread still routes (a directive included), a failed
 * read routes by channel (AC-24, design step 7); the loss is logged, not thrown.
 */
async function threadOwner(
  message: HumanMessage,
  {threads, log}: Pick<SlackEventDeps, 'threads' | 'log'>,
  fields: LogFields,
): Promise<{claimed: Workstream | undefined; failed: boolean}> {
  if (messageKind(message) !== MESSAGE_KINDS.REPLY) return {claimed: undefined, failed: false}
  try {
    return {claimed: await threads.get(message.channel, threadRoot(message)), failed: false}
  } catch {
    log({...fields, outcome: OUTCOMES.KV_LIMIT})
    return {claimed: undefined, failed: true}
  }
}

/**
 * Routes the message and writes its record unless the filter drops it or the record exists. A top-level message also
 * claims its own thread for the routed workstream, in the request path, so a later claim wins (AC-24); a reply never
 * touches the claim, so its TTL runs out on its own. KV failures are logged and never fail the request.
 */
async function recordMessage(
  payload: MessagePayload,
  config: BridgeConfig,
  {store, threads, waitUntil, log}: SlackEventDeps,
  delivery: DeliveryDeps,
): Promise<void> {
  const fields: LogFields = {event_id: payload.eventId, channel: payload.message.channel, ts: payload.message.ts}
  const filtered = filterMessage(payload, config.channelMap)
  if (!filtered.ok) {
    log({...fields, outcome: `ignored:${filtered.reason}`})
    return
  }
  const message = filtered.message

  const key = recordKey(message)
  try {
    if (await store.has(key)) {
      log({...fields, outcome: `ignored:${IGNORE_REASONS.DUPLICATE}`})
      return
    }
  } catch {
    log({...fields, outcome: OUTCOMES.KV_LIMIT})
  }

  const connected = new Set(Object.keys(config.relayUrls) as Workstream[])
  const lookup = await threadOwner(message, {threads, log}, fields)
  const decision = lookup.failed
    ? channelRoute(message, config.channelMap)
    : route(message, config.channelMap, lookup.claimed, connected, payload.botUserId)

  // A failed record write loses only dedupe and the ledger line; the thread claim below is an independent key.
  let recorded = false
  try {
    await store.put(messageRecord(message, {ws: decision.ws, via: decision.via}))
    recorded = true
  } catch {
    log({...fields, outcome: OUTCOMES.KV_LIMIT})
  }
  if (decision.kind === MESSAGE_KINDS.TOP) {
    try {
      await threads.put(message.channel, message.ts, decision.ws)
    } catch {
      log({...fields, outcome: OUTCOMES.KV_LIMIT})
    }
  }
  if (recorded) log({...fields, outcome: OUTCOMES.RECORDED, ws: decision.ws, via: decision.via})

  // The instant ack and delivery run after the 200; a surprise failure is logged, never thrown back at Slack.
  waitUntil(
    (async () => {
      // The ack starts first but never delays delivery (AC-32): the two run alongside each other.
      const acked =
        decision.kind === MESSAGE_KINDS.TOP ? instantAck(delivery, message, decision, fields, log) : Promise.resolve()
      await Promise.all([acked, deliver(delivery, message, decision, payload.eventId)])
    })().catch(() => {
      log({...fields, outcome: OUTCOMES.FAILED, ws: decision.ws, via: decision.via})
    }),
  )
}

/**
 * The instant ack (D1): a routed top-level message is answered at once, so the requester sees where it went
 * without waiting on the relay. Posted once — a retried event is a duplicate and returns before this — and a
 * failure is logged like any failing Slack call, never blocking delivery (AC-32). Its ts is noted in the inbox,
 * so the fast-lane pickup can react on it; when the pickup already arrived, the reaction is added here. Losing the
 * note costs only the reaction.
 */
async function instantAck(
  delivery: DeliveryDeps,
  message: HumanMessage,
  decision: RouteDecision,
  fields: LogFields,
  log: SlackEventDeps['log'],
): Promise<void> {
  let ackTs: string | undefined
  try {
    ackTs = await delivery.slack.postMessage(message.channel, NOTICES.instantAck(decision.ws), message.ts)
  } catch {
    log({...fields, outcome: OUTCOMES.FAILED, ws: decision.ws, via: decision.via})
    return
  }
  if (ackTs === undefined) return
  let pickedUp: boolean
  try {
    pickedUp = await delivery.inbox.noteAck(message.channel, message.ts, ackTs)
  } catch {
    log({...fields, outcome: OUTCOMES.KV_LIMIT, ws: decision.ws, via: decision.via})
    return
  }
  if (!pickedUp) return
  try {
    await delivery.slack.addReaction(message.channel, ackTs, PICKED_UP_REACTION)
  } catch {
    log({...fields, outcome: OUTCOMES.FAILED, ws: decision.ws, via: decision.via})
  }
}
