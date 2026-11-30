import type {ReserveStore} from '@infrastructure/relay-gate'
import {claimAlertCall, memoryReserveStore, reserveCall} from '@infrastructure/relay-gate'

export type GateCall = {ws: string; nowMs: number}

/** A RELAY_GATE binding with one in-memory store per workstream; `fail` throws, `hang` never resolves. */
export function fakeGate(
  fail: {reserve?: boolean; claimAlert?: boolean; hang?: boolean} = {},
  clock: () => number = () => Date.now(),
) {
  const stores = new Map<string, ReserveStore>()
  const calls: GateCall[] = []
  const storeOf = (id: string): ReserveStore => {
    let store = stores.get(id)
    if (store === undefined) {
      store = memoryReserveStore()
      stores.set(id, store)
    }
    return store
  }
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      reserve: (nowMs: number): Promise<{ok: true} | {ok: false; retry_at: string}> => {
        calls.push({ws: id, nowMs})
        if (fail.reserve) return Promise.reject(new Error('fake gate failure'))
        if (fail.hang) return new Promise(() => {})
        return Promise.resolve(reserveCall(storeOf(id), nowMs))
      },
      claimAlert: (): Promise<boolean> => {
        if (fail.claimAlert) return Promise.reject(new Error('fake gate failure'))
        return Promise.resolve(claimAlertCall(storeOf(id), clock()))
      },
    }),
  }
  return {namespace: namespace as unknown as DurableObjectNamespace, calls, stores}
}
