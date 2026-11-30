import {ackCall, listCall, memoryInboxRows, putCall} from '@infrastructure/inbox-queue'
import type {InboxEntry} from '@infrastructure/inbox-store'

import {NOW_MS} from './delivery'

/** An INBOX_QUEUE binding over one in-memory store; `fail` throws, `hang` never resolves. */
export function fakeInboxQueue(
  fail: {put?: boolean; list?: boolean; ack?: boolean; hang?: boolean} = {},
  clock: () => number = () => NOW_MS,
) {
  const rows = memoryInboxRows()
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({
      put: (channel: string, ts: string, envelope: string): Promise<string> => {
        if (fail.put) return Promise.reject(new Error('fake inbox failure'))
        if (fail.hang) return new Promise(() => {})
        return Promise.resolve(putCall(rows, channel, ts, envelope, clock()))
      },
      list: (since: string | undefined): Promise<InboxEntry[]> => {
        if (fail.list) return Promise.reject(new Error('fake inbox failure'))
        return Promise.resolve(listCall(rows, since, clock()))
      },
      ack: (id: string): Promise<void> => {
        if (fail.ack) return Promise.reject(new Error('fake inbox failure'))
        ackCall(rows, id)
        return Promise.resolve()
      },
    }),
  }
  return {namespace: namespace as unknown as DurableObjectNamespace, rows}
}
