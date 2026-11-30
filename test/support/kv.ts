import {INBOX_PREFIX} from '@infrastructure/inbox-store'

export type KvPut = {key: string; value: string; options?: KVNamespacePutOptions}
export type KvCalls = {get: string[]; put: KvPut[]; list: unknown[]; delete: string[]}

/** The record and thread-claim puts, without the fast-lane inbox entry deliver() writes on every delivery. */
export const recordPuts = (calls: KvPut[]) => calls.filter((put) => !put.key.startsWith(INBOX_PREFIX))

/** In-memory KV that records every call; `fail` makes that operation throw like an exhausted daily limit. */
export function fakeKv(fail: {get?: boolean; put?: boolean; list?: boolean} = {}, pageSize = 1000) {
  const values = new Map<string, string>()
  const metadata = new Map<string, unknown>()
  const calls: KvCalls = {get: [], put: [], list: [], delete: []}
  const kv = {
    get: async (key: string) => {
      calls.get.push(key)
      if (fail.get) throw new Error('fake KV get failure')
      return values.get(key) ?? null
    },
    put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
      calls.put.push({key, value, options})
      if (fail.put) throw new Error('fake KV put failure')
      values.set(key, value)
      metadata.set(key, options?.metadata)
    },
    list: async (options?: {prefix?: string; cursor?: string; limit?: number}) => {
      calls.list.push(options)
      if (fail.list) throw new Error('fake KV list failure')
      const limit = options?.limit ?? pageSize
      const names = [...values.keys()].filter((key) => key.startsWith(options?.prefix ?? '')).sort()
      const start = options?.cursor === undefined || options.cursor === '' ? 0 : Number(options.cursor)
      const keys = names.slice(start, start + limit)
      const complete = start + limit >= names.length
      return {
        keys: keys.map((name) => ({name, metadata: metadata.get(name)})),
        list_complete: complete,
        cursor: complete ? '' : String(start + limit),
        cacheStatus: null,
      }
    },
    delete: async (key: string) => {
      calls.delete.push(key)
      values.delete(key)
      metadata.delete(key)
    },
  }
  const callCount = () => calls.get.length + calls.put.length + calls.list.length + calls.delete.length
  return {kv: kv as unknown as KVNamespace, calls, callCount}
}
