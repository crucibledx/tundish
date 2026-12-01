import type {BridgeConfig} from '@domain/config'
import {ackInbox} from '@application/ack-inbox'
import {checkHealth} from '@application/check-health'
import {claimThread} from '@application/claim-thread'
import type {DeliveryDeps} from '@application/deliver'
import {handleSlackEvent} from '@application/handle-slack-event'
import {readInbox} from '@application/read-inbox'
import {readLedger} from '@application/read-ledger'
import {reserveRelay} from '@application/reserve'
import {retryPending} from '@application/retry-pending'
import {loadConfig} from '@infrastructure/config'
import type {Env} from '@infrastructure/env'
import {doRelayGate} from '@infrastructure/gate-client'
import {jsonResponse, readBody} from '@infrastructure/http'
import {doInboxStore} from '@infrastructure/inbox-store'
import {logDecision, OUTCOMES} from '@infrastructure/logging'
import {kvLedgerReader, kvMessageStore} from '@infrastructure/message-store'
import {kvPendingStore} from '@infrastructure/pending-store'
import {createRouter} from '@infrastructure/router'
import {webApiClient} from '@infrastructure/slack-client'
import {kvThreadMap} from '@infrastructure/thread-map'

export {InboxQueue} from '@infrastructure/inbox-queue'
export {RelayGate} from '@infrastructure/relay-gate'

const MAX_EVENT_BYTES = 256 * 1024
const MAX_BEARER_BODY_BYTES = 8 * 1024

const decoder = new TextDecoder()

function deliveryDeps(env: Env, config: BridgeConfig): DeliveryDeps {
  return {
    config,
    kv: env.BRIDGE_KV,
    gate: doRelayGate(env.RELAY_GATE),
    inbox: doInboxStore(env.INBOX_QUEUE),
    pending: kvPendingStore(env.BRIDGE_KV),
    slack: webApiClient(config.slackBotToken),
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (decision) => logDecision(decision),
  }
}

const fetch = createRouter<Env>({
  '/health': {
    GET: (_request, env) => {
      const report = checkHealth(loadConfig(env))
      return jsonResponse(report.status, report.body)
    },
  },
  '/ledger': {
    GET: (request, env) =>
      readLedger(
        {
          authorization: request.headers.get('Authorization'),
          since: new URL(request.url).searchParams.get('since'),
        },
        {config: loadConfig(env), reader: kvLedgerReader(env.BRIDGE_KV)},
      ).then((result) => jsonResponse(result.status, result.body)),
  },
  '/slack/events': {
    POST: async (request, env, ctx) => {
      const body = await readBody(request, MAX_EVENT_BYTES)
      if (body === undefined) return jsonResponse(413, {ok: false, error: 'payload_too_large'})
      const result = await handleSlackEvent(
        {
          body,
          timestamp: request.headers.get('X-Slack-Request-Timestamp'),
          signature: request.headers.get('X-Slack-Signature'),
        },
        {
          config: loadConfig(env),
          store: kvMessageStore(env.BRIDGE_KV),
          threads: kvThreadMap(env.BRIDGE_KV),
          delivery: (config) => deliveryDeps(env, config),
          waitUntil: (promise) => ctx.waitUntil(promise),
          log: (decision) => logDecision(decision),
        },
      )
      return jsonResponse(result.status, result.body)
    },
  },
  '/claim': {
    POST: async (request, env) => {
      const body = await readBody(request, MAX_BEARER_BODY_BYTES)
      const result = await claimThread(
        body === undefined ? undefined : decoder.decode(body),
        request.headers.get('Authorization'),
        {config: loadConfig(env), threads: kvThreadMap(env.BRIDGE_KV)},
      )
      return jsonResponse(result.status, result.body)
    },
  },
  '/inbox': {
    GET: (request, env) =>
      readInbox(
        {
          authorization: request.headers.get('Authorization'),
          since: new URL(request.url).searchParams.get('since'),
        },
        {config: loadConfig(env), inbox: doInboxStore(env.INBOX_QUEUE)},
      ).then((result) => jsonResponse(result.status, result.body)),
  },
  '/inbox/ack': {
    POST: async (request, env, ctx) => {
      const body = await readBody(request, MAX_BEARER_BODY_BYTES)
      const result = await ackInbox(
        body === undefined ? undefined : decoder.decode(body),
        request.headers.get('Authorization'),
        {
          config: loadConfig(env),
          inbox: doInboxStore(env.INBOX_QUEUE),
          slack: (config) => webApiClient(config.slackBotToken),
          waitUntil: (promise) => ctx.waitUntil(promise),
          log: (decision) => logDecision(decision),
        },
      )
      return jsonResponse(result.status, result.body)
    },
  },
  '/reserve': {
    POST: async (request, env) => {
      const body = await readBody(request, MAX_BEARER_BODY_BYTES)
      const result = await reserveRelay(
        body === undefined ? undefined : decoder.decode(body),
        request.headers.get('Authorization'),
        {config: loadConfig(env), gate: doRelayGate(env.RELAY_GATE), now: () => Date.now()},
      )
      return jsonResponse(result.status, result.body)
    },
  },
})

/** The pending cron: entries whose not_before passed get one retry, expired ones the give-up notice. */
async function scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  const config = loadConfig(env)
  if (!config.ok) {
    logDecision({outcome: OUTCOMES.CONFIG_INVALID})
    return
  }
  ctx.waitUntil(retryPending(deliveryDeps(env, config.config)))
}

export default {fetch, scheduled} satisfies ExportedHandler<Env>
