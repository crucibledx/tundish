import type {Workstream} from '@domain/workstreams'

import type {ReserveResult} from './relay-gate'

export type RelayGateClient = {
  reserve(ws: Workstream, nowMs: number): Promise<ReserveResult>
  /** True for the first claim of the current UTC hour; the per-workstream object makes it atomic (AC-31). */
  claimAlert(ws: Workstream, nowMs: number): Promise<boolean>
}

/** Rejects with `cause` after `ms`; the underlying call is left to settle on its own. */
export function withTimeout<T>(promise: Promise<T>, ms: number, cause: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(cause)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** The gate over its Durable Object binding, one instance per workstream; a call times out after 2 s (fail closed). */
export function doRelayGate(namespace: DurableObjectNamespace, timeoutMs = 2_000): RelayGateClient {
  return {
    reserve: (ws, nowMs) => {
      const stub = namespace.get(namespace.idFromName(ws)) as unknown as {
        reserve(now: number): Promise<ReserveResult>
      }
      return withTimeout(stub.reserve(nowMs), timeoutMs, 'relay gate timed out')
    },
    claimAlert: (ws, nowMs) => {
      const stub = namespace.get(namespace.idFromName(ws)) as unknown as {
        claimAlert(now: number): Promise<boolean>
      }
      return withTimeout(stub.claimAlert(nowMs), timeoutMs, 'relay gate timed out')
    },
  }
}
