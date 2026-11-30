import type {Workstream} from '@domain/workstreams'

export const THREAD_TTL_SECONDS = 30 * 24 * 60 * 60

const key = (channel: string, threadTs: string) => `thread:${channel}:${threadTs}`

/** Which workstream owns a thread. Replies read it; top-level messages and claims write it. */
export type ThreadMap = {
  get(channel: string, threadTs: string): Promise<Workstream | undefined>
  put(channel: string, threadTs: string, ws: Workstream): Promise<void>
  /**
   * Claims a thread, returning the previous owner (null when unclaimed). Each claim resets the TTL. KV has no atomic
   * read-modify-write, so under concurrent claims the last write still wins but `previous` is best effort.
   */
  claim(channel: string, threadTs: string, ws: Workstream): Promise<Workstream | null>
}

export function kvThreadMap(kv: KVNamespace): ThreadMap {
  return {
    get: async (channel, threadTs) => {
      const value = await kv.get(key(channel, threadTs))
      return value === null ? undefined : (value as Workstream)
    },
    put: (channel, threadTs, ws) => kv.put(key(channel, threadTs), ws, {expirationTtl: THREAD_TTL_SECONDS}),
    claim: async (channel, threadTs, ws) => {
      const previous = await kv.get(key(channel, threadTs))
      await kv.put(key(channel, threadTs), ws, {expirationTtl: THREAD_TTL_SECONDS})
      return previous === null ? null : (previous as Workstream)
    },
  }
}
