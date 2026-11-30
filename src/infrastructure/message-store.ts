import {MESSAGE_TTL_SECONDS, type MessageRecord} from '@domain/message-record'

export type MessageStore = {
  has(key: string): Promise<boolean>
  put(record: MessageRecord): Promise<void>
}

/** Message records in KV: an empty value with the ledger line as metadata, so listing a day needs no reads. */
export function kvMessageStore(kv: KVNamespace): MessageStore {
  return {
    has: async (key) => (await kv.get(key)) !== null,
    put: (record) => kv.put(record.key, '', {expirationTtl: MESSAGE_TTL_SECONDS, metadata: record.metadata}),
  }
}

export type StoredRecord = {key: string; metadata: unknown}

export type LedgerReader = {
  list(prefix: string): Promise<StoredRecord[]>
}

/** Lists every message record under a prefix, following KV's cursor; the ledger's filter lives in the domain. */
export function kvLedgerReader(kv: KVNamespace): LedgerReader {
  return {
    list: async (prefix) => {
      const records: StoredRecord[] = []
      let cursor: string | undefined
      do {
        const page: KVNamespaceListResult<unknown, string> = await kv.list({prefix, cursor})
        for (const key of page.keys) records.push({key: key.name, metadata: key.metadata})
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor !== undefined)
      return records
    },
  }
}
