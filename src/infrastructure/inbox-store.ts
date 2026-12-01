import type {Envelope} from '@domain/envelope'

import type {AckOutcome} from './inbox-queue'

/** Routed envelopes are pickup-able for one hour; the fast-lane runner polls every 15 seconds. */
export const INBOX_TTL_SECONDS = 60 * 60
/**
 * A message's pickup state (its instant-ack note) outlives its entry: the runner retries a run cut off by the Droid
 * usage limit for up to 6 hours after the message, and the retry's picked-up ack must still find the note.
 */
export const PICKUP_TTL_SECONDS = 8 * 60 * 60
/** One page is plenty for a 15 s poller; the caller's cursor carries the rest to the next call. */
export const INBOX_PAGE_SIZE = 100

export type InboxEntry = {id: string; envelope: Envelope}

export type InboxStore = {
  /** One entry per routed message; the object allocates the id inside put (see InboxQueue.put). */
  put(channel: string, ts: string, envelope: Envelope): Promise<void>
  /** Ids after `since`, in order (the 13-digit epoch prefix keeps lexicographic order chronological). */
  list(since: string | undefined): Promise<InboxEntry[]>
  /** Removes the entry and settles its message's pickup reaction (see ackCall). */
  ack(id: string, pickedUp: boolean): Promise<AckOutcome>
  /**
   * Notes the ts of the bridge's instant ack for a top-level message, so its pickup can be marked. Resolves to true
   * when the runner's pickup already arrived: the caller then adds the reaction itself.
   */
  noteAck(channel: string, ts: string, ackTs: string): Promise<boolean>
}

/** `<ms>:<channel>:<ts>`: unique per message, and it sorts by arrival time until the year 2286. */
export const inboxId = (nowMs: number, channel: string, ts: string): string => `${nowMs}:${channel}:${ts}`

/**
 * Boundary input on /inbox?since= and /inbox/ack: only ids inboxId can produce from a schema-valid Slack
 * event reach the store (channel and ts shapes mirror the slack-event schema, the 13-digit ms prefix is ours).
 */
const ID_PATTERN = /^\d{13}:[A-Z][A-Z0-9]{1,63}:\d{1,10}\.\d{1,9}$/
export const validInboxId = (id: string): boolean => ID_PATTERN.test(id)

/** The message a valid inbox id points at. */
export function inboxMessage(id: string): {channel: string; ts: string} {
  const [, channel = '', ts = ''] = id.split(':')
  return {channel, ts}
}

/**
 * The inbox over its Durable Object binding. One object serializes every call, so pickup is consistent:
 * a list can never skip an entry that a slower list response hid, and there is no per-key write rate
 * limit to drop envelopes under a burst (the failure modes of the KV inbox this replaced).
 */
export function doInboxStore(namespace: DurableObjectNamespace): InboxStore {
  const stub = () =>
    namespace.get(namespace.idFromName('inbox')) as unknown as {
      put(channel: string, ts: string, envelope: string): Promise<string>
      list(since: string | undefined): Promise<InboxEntry[]>
      ack(id: string, pickedUp: boolean): Promise<AckOutcome>
      noteAck(channel: string, ts: string, ackTs: string): Promise<boolean>
    }
  return {
    put: async (channel, ts, envelope) => {
      await stub().put(channel, ts, JSON.stringify(envelope))
    },
    list: (since) => stub().list(since),
    ack: (id, pickedUp) => stub().ack(id, pickedUp),
    noteAck: (channel, ts, ackTs) => stub().noteAck(channel, ts, ackTs),
  }
}
