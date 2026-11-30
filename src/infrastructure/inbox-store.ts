import type {Envelope} from '@domain/envelope'

/** Routed envelopes are pickup-able for one hour; the fast-lane runner polls every 15 seconds. */
export const INBOX_TTL_SECONDS = 60 * 60
export const INBOX_PREFIX = 'inbox:'
/** One page is plenty for a 15 s poller; the caller's cursor carries the rest to the next call. */
export const INBOX_PAGE_SIZE = 100

export type InboxEntry = {id: string; envelope: Envelope}

/** The newest inbox id; a poller whose cursor is here reads this one key instead of paying for a KV list. */
export const INBOX_LATEST_KEY = 'inbox:latest'

export type InboxStore = {
  /** One entry per routed message; the id derives from the channel and ts, so a redelivery overwrites. */
  put(id: string, envelope: Envelope): Promise<void>
  /** The newest entry id, or null when the inbox is empty. One KV read, no list. */
  latest(): Promise<string | null>
  /** Ids after `since`, in order (the 13-digit epoch prefix keeps lexicographic order chronological). */
  list(since: string | undefined): Promise<InboxEntry[]>
  delete(id: string): Promise<void>
}

/** `<ms>:<channel>:<ts>`: unique per message, and it sorts by arrival time until the year 2286. */
export const inboxId = (nowMs: number, channel: string, ts: string): string => `${nowMs}:${channel}:${ts}`

/**
 * Boundary input on /inbox?since= and /inbox/ack: only ids inboxId can produce from a schema-valid Slack
 * event reach the store (channel and ts shapes mirror the slack-event schema, the 13-digit ms prefix is ours).
 */
const ID_PATTERN = /^\d{13}:[A-Z][A-Z0-9]{1,63}:\d{1,10}\.\d{1,9}$/
export const validInboxId = (id: string): boolean => ID_PATTERN.test(id)

export function kvInboxStore(kv: KVNamespace): InboxStore {
  return {
    put: async (id, envelope) => {
      // Pointer first: if it fails, no entry exists that a caught-up poller could never see. If the entry
      // write then fails, the pointer is merely ahead of the inbox — polls pay a list until the pointer
      // expires, but nothing is stranded (the envelope was already relayed; this is the pickup copy).
      await kv.put(INBOX_LATEST_KEY, id, {expirationTtl: INBOX_TTL_SECONDS})
      await kv.put(INBOX_PREFIX + id, JSON.stringify(envelope), {expirationTtl: INBOX_TTL_SECONDS})
    },
    latest: () => kv.get(INBOX_LATEST_KEY),
    list: async (since) => {
      const page = await kv.list({prefix: INBOX_PREFIX})
      const entries: InboxEntry[] = []
      for (const {name} of page.keys) {
        if (name === INBOX_LATEST_KEY) continue
        const id = name.slice(INBOX_PREFIX.length)
        if (since !== undefined && id <= since) continue
        const raw = await kv.get(name)
        if (raw === null) continue
        entries.push({id, envelope: JSON.parse(raw) as Envelope})
        if (entries.length >= INBOX_PAGE_SIZE) break
      }
      return entries
    },
    delete: (id) => kv.delete(INBOX_PREFIX + id),
  }
}
