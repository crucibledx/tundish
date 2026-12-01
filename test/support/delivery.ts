import {type BridgeConfig, validateConfig} from '@domain/config'
import type {HumanMessage} from '@domain/slack-event'
import type {DeliveryDeps} from '@application/deliver'
import type {RelayGateClient} from '@infrastructure/gate-client'
import type {InboxEntry, InboxStore} from '@infrastructure/inbox-store'
import {inboxId} from '@infrastructure/inbox-store'
import type {Decision} from '@infrastructure/logging'
import {kvPendingStore} from '@infrastructure/pending-store'
import {clearUserNameCache, webApiClient} from '@infrastructure/slack-client'

import {FAKE_SECRETS} from './env'
import {type FetchCall, okFetch, stubFetch} from './fetch'
import {fakeGate} from './gate'
import {fakeKv} from './kv'

export const message = (fields: Record<string, unknown> = {}): HumanMessage =>
  ({
    type: 'message',
    channel: 'C000TEST',
    user: 'U000TEST',
    ts: '1764092400.000100',
    text: 'fake message text',
    ...fields,
  }) as HumanMessage

/** 2025-11-25T17:40:00Z, the clock the delivery tests run at; the next hour boundary is 18:00 UTC. */
export const NOW_MS = 1_764_092_400_000

export function fakeConfig(): BridgeConfig {
  const result = validateConfig(FAKE_SECRETS)
  if (!result.ok) throw new Error('fake config is invalid')
  return result.config
}

export type FakeDelivery = {
  deps: DeliveryDeps
  kv: ReturnType<typeof fakeKv>
  gate: ReturnType<typeof fakeGate>
  /** The inbox entries the delivery wrote, in insertion order. */
  inbox: InboxEntry[]
  network: ReturnType<typeof stubFetch>
  sleeps: number[]
  logs: Decision[]
  setNow: (ms: number) => void
  /** Moves the fake clock; the sleep fake advances it too, so deadline math matches real timing. */
  advance: (ms: number) => void
  restore: () => void
}

/**
 * Delivery deps on fakes: in-memory KV, gate and clock, a stubbed fetch (everything 200 by default), sleeps recorded
 * not waited, logs captured. The user-name cache is cleared so each test re-resolves.
 */
export function fakeDelivery(
  options: {
    fetch?: (call: FetchCall) => Response | Promise<Response>
    gate?: ReturnType<typeof fakeGate>
    now?: number
  } = {},
): FakeDelivery {
  clearUserNameCache()
  const kv = fakeKv()
  const network = stubFetch(options.fetch ?? okFetch)
  const sleeps: number[] = []
  const logs: Decision[] = []
  let nowValue = options.now ?? NOW_MS
  const gate = options.gate ?? fakeGate({}, () => nowValue)
  const stub = (ws: string) =>
    gate.namespace.get(gate.namespace.idFromName(ws)) as unknown as {
      reserve(now: number): Promise<{ok: true} | {ok: false; retry_at: string}>
      claimAlert(): Promise<boolean>
    }
  const client: RelayGateClient = {
    reserve: (ws, nowMs) => stub(ws).reserve(nowMs),
    claimAlert: (ws) => stub(ws).claimAlert(),
  }
  const inboxEntries: InboxEntry[] = []
  let inboxSeq = 0
  const inbox: InboxStore = {
    put: async (channel, ts, envelope) => {
      inboxEntries.push({id: inboxId(NOW_MS + inboxSeq++, channel, ts), envelope})
    },
    list: async (since) => inboxEntries.filter((entry) => since === undefined || entry.id > since),
    ack: async (id) => {
      const index = inboxEntries.findIndex((entry) => entry.id === id)
      if (index >= 0) inboxEntries.splice(index, 1)
      return {kind: 'cleared'}
    },
    noteAck: async () => false,
  }
  const deps: DeliveryDeps = {
    config: fakeConfig(),
    kv: kv.kv,
    gate: client,
    inbox,
    pending: kvPendingStore(kv.kv),
    slack: webApiClient('xoxb-fake', globalThis.fetch),
    fetch: globalThis.fetch,
    sleep: (ms) => {
      sleeps.push(ms)
      nowValue += ms
      return Promise.resolve()
    },
    now: () => nowValue,
    log: (decision) => logs.push(decision),
  }
  return {
    deps,
    kv,
    gate,
    inbox: inboxEntries,
    network,
    sleeps,
    logs,
    setNow: (ms) => (nowValue = ms),
    advance: (ms) => (nowValue += ms),
    restore: network.restore,
  }
}
