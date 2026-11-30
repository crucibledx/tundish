import type {Workstream} from '@domain/workstreams'
import {OUTCOMES} from '@infrastructure/logging'
import type {PendingEntry} from '@infrastructure/pending-store'
import {postRelay} from '@infrastructure/relay-client'

import {
  ack,
  alertGiveUps,
  DEFAULT_TIMING,
  type DeliveryDeps,
  type DeliveryTiming,
  giveUp,
  legacyInstantAck,
} from './deliver'

/** At most 8 entries per run: the free plan allows 50 subrequests (AC-31). */
const MAX_PER_RUN = 8

export type RetryPendingDeps = DeliveryDeps

async function keepPending(deps: DeliveryDeps, key: string, entry: PendingEntry, notBefore: string): Promise<void> {
  const {envelope} = entry
  try {
    await deps.pending.update(key, {...entry, attempts: entry.attempts + 1, not_before: notBefore})
  } catch {
    deps.log({channel: envelope.channel, ts: envelope.ts, ws: envelope.ws, outcome: OUTCOMES.KV_LIMIT})
  }
}

/**
 * The cron: expired entries first, then the oldest message first, at most 8 per run (AC-31). Past the deadline the
 * entry is given up with the D2 notice and the alert; an entry whose workstream lost its relay is re-routed by
 * channel; a future not_before is skipped; otherwise one retry: 2xx acks and deletes, a permanent response gives up
 * at once, anything else keeps the entry until its deadline. A failed list skips the whole run (AC-42).
 */
export async function retryPending(deps: DeliveryDeps, timing: DeliveryTiming = DEFAULT_TIMING): Promise<void> {
  let keys
  try {
    keys = await deps.pending.list()
  } catch {
    deps.log({outcome: OUTCOMES.KV_LIMIT})
    return
  }
  const nowIso = new Date(deps.now()).toISOString()
  const expiredFirst = (key: {deadline: string}) => (key.deadline <= nowIso ? 0 : 1)
  // The message ts ends the key (pending:<channel>:<ts>), so the oldest message sorts first across channels.
  const messageTs = (key: {key: string}) => key.key.slice(key.key.lastIndexOf(':') + 1)
  // Future holds cost nothing to skip, so the 8 slots go to entries expired or due right now (AC-31).
  const batch = keys
    .filter((key) => key.deadline <= nowIso || key.not_before <= nowIso)
    .sort((a, b) => {
      const byExpiry = expiredFirst(a) - expiredFirst(b)
      if (byExpiry !== 0) return byExpiry
      const [ta, tb] = [messageTs(a), messageTs(b)]
      return ta < tb ? -1 : ta > tb ? 1 : 0
    })
    .slice(0, MAX_PER_RUN)

  const givenUp = new Map<Workstream, number>()
  for (const {key} of batch) {
    let entry: PendingEntry | undefined
    try {
      entry = await deps.pending.get(key)
    } catch {
      deps.log({outcome: OUTCOMES.KV_LIMIT})
      continue
    }
    if (entry === undefined) continue
    const {envelope} = entry
    const fields = {channel: envelope.channel, ts: envelope.ts, ws: envelope.ws}

    // Each entry is judged against the current clock: earlier entries' gate, relay and Slack calls take real time.
    if (entry.deadline <= new Date(deps.now()).toISOString()) {
      await giveUp(deps, envelope)
      givenUp.set(envelope.ws, (givenUp.get(envelope.ws) ?? 0) + 1)
      try {
        await deps.pending.delete(key)
      } catch {
        deps.log({...fields, outcome: OUTCOMES.KV_LIMIT})
      }
      continue
    }
    if (entry.not_before > new Date(deps.now()).toISOString()) continue

    // A workstream that lost its relay since the entry was stored is re-routed by channel (AC-31); a delivered
    // fallback envelope still owes the not-connected note from its original routing (AC-32).
    const connected = deps.config.relayUrls[envelope.ws] !== undefined
    const unconnected = connected ? entry.unconnected : envelope.ws
    const target = connected ? envelope.ws : deps.config.channelMap[envelope.channel]
    if (target === undefined) continue
    const out = {...envelope, ws: target}

    // From here the outcome belongs to the workstream the envelope goes to (the re-routed target included).
    const outFields = {channel: out.channel, ts: out.ts, ws: out.ws}
    let reserved
    try {
      reserved = await deps.gate.reserve(target, deps.now())
    } catch {
      deps.log({...outFields, outcome: OUTCOMES.KV_LIMIT})
      await keepPending(deps, key, entry, new Date(deps.now() + timing.retryPendingMs).toISOString())
      continue
    }
    if (!reserved.ok) {
      await keepPending(deps, key, entry, reserved.retry_at)
      continue
    }

    // The reservation took real time: the deadline may have passed while it ran, so recheck before the send.
    if (entry.deadline <= new Date(deps.now()).toISOString()) {
      await giveUp(deps, out, 'channel')
      givenUp.set(out.ws, (givenUp.get(out.ws) ?? 0) + 1)
      try {
        await deps.pending.delete(key)
      } catch {
        deps.log({...outFields, outcome: OUTCOMES.KV_LIMIT})
      }
      continue
    }

    const url = deps.config.relayUrls[target]
    const secret = deps.config.relaySecrets[target]
    if (url === undefined || secret === undefined) continue
    const result = await postRelay(deps.fetch, url, secret, JSON.stringify(out), timing.attemptTimeoutMs)

    if (result.type === 'accepted') {
      deps.log({...outFields, outcome: OUTCOMES.DELIVERED, status: result.status})
      // A legacy top-level entry owes the instant ack, but only once (D1): the marker must be durable before
      // the ack is posted, or a failed delete below would let the next retry post it again. If the marker
      // cannot be persisted, the ack is skipped rather than risk a duplicate.
      let owed = out.kind === 'top' && entry.instant_ack_attempted !== true
      if (owed) {
        try {
          await deps.pending.update(key, {...entry, instant_ack_attempted: true})
        } catch {
          deps.log({...outFields, outcome: OUTCOMES.KV_LIMIT})
          owed = false
        }
      }
      if (owed) await legacyInstantAck(deps, out, 'channel', entry.instant_ack_attempted)
      await ack(deps, out, 'channel', unconnected)
      try {
        await deps.pending.delete(key)
      } catch {
        deps.log({...outFields, outcome: OUTCOMES.KV_LIMIT})
      }
      continue
    }
    if (result.type === 'permanent') {
      deps.log({...outFields, outcome: OUTCOMES.FAILED, status: result.status})
      await giveUp(deps, out, 'channel')
      givenUp.set(out.ws, (givenUp.get(out.ws) ?? 0) + 1)
      try {
        await deps.pending.delete(key)
      } catch {
        deps.log({...outFields, outcome: OUTCOMES.KV_LIMIT})
      }
      continue
    }
    // Retryable (5xx, network, timeout, 429): keep the entry until its deadline.
    deps.log({...outFields, outcome: OUTCOMES.PENDING, status: result.type === 'retryable' ? result.status : 429})
    await keepPending(deps, key, entry, new Date(deps.now() + timing.retryPendingMs).toISOString())
  }
  if (givenUp.size > 0) await alertGiveUps(deps, givenUp)
}
