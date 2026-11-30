import type {Envelope} from '@domain/envelope'
import type {Workstream} from '@domain/workstreams'

export const PENDING_TTL_SECONDS = 24 * 60 * 60
export const PENDING_PREFIX = 'pending:'

export type PendingEntry = {
  envelope: Envelope
  attempts: number
  /** ISO time; the cron skips the entry until then. */
  not_before: string
  /** ISO time one hour after the entry was first stored; past it, the cron gives up. */
  deadline: string
  /** The workstream the routing named but could not reach; the cron's ack still posts the not-connected note. */
  unconnected?: Workstream
  /**
   * Set when the request path already tried the instant ack (entries stored since it exists). Legacy entries
   * predate it and owe the instant ack on the first successful cron retry; they never get a second one (D1).
   */
  instant_ack_attempted?: boolean
}

export type PendingKey = {key: string; not_before: string; deadline: string}

export type PendingStore = {
  put(channel: string, ts: string, entry: PendingEntry): Promise<void>
  get(key: string): Promise<PendingEntry | undefined>
  update(key: string, entry: PendingEntry): Promise<void>
  delete(key: string): Promise<void>
  /** Every pending key with its schedule, for the cron; throws when the daily KV limit is out. */
  list(): Promise<PendingKey[]>
}

const key = (channel: string, ts: string) => `${PENDING_PREFIX}${channel}:${ts}`

export function kvPendingStore(kv: KVNamespace): PendingStore {
  const write = (name: string, entry: PendingEntry) =>
    kv.put(name, JSON.stringify(entry), {
      expirationTtl: PENDING_TTL_SECONDS,
      metadata: {not_before: entry.not_before, deadline: entry.deadline},
    })
  return {
    put: (channel, ts, entry) => write(key(channel, ts), entry),
    get: async (name) => {
      const raw = await kv.get(name)
      return raw === null ? undefined : (JSON.parse(raw) as PendingEntry)
    },
    update: (name, entry) => write(name, entry),
    delete: (name) => kv.delete(name),
    list: async () => {
      const keys: PendingKey[] = []
      let cursor: string | undefined
      do {
        const page = await kv.list({prefix: PENDING_PREFIX, cursor})
        for (const {name, metadata} of page.keys) {
          const schedule = metadata as {not_before?: string; deadline?: string} | null
          if (schedule?.not_before !== undefined && schedule.deadline !== undefined) {
            keys.push({key: name, not_before: schedule.not_before, deadline: schedule.deadline})
          }
        }
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor !== undefined)
      return keys
    },
  }
}
