import type {SecretName} from '@domain/config'
import type {Env} from '@infrastructure/env'

import {fakeGate} from './gate'
import {fakeInboxQueue} from './inbox'

export const FAKE_SECRETS: Record<SecretName, string> = {
  SLACK_SIGNING_SECRET: 'fake-signing-secret',
  SLACK_BOT_TOKEN: 'xoxb-fake',
  CHANNEL_MAP: JSON.stringify({C000TEST: 'root', C000TEST2: 'forge'}),
  RELAY_URLS: JSON.stringify({root: 'https://relay.test/root', forge: 'https://relay.test/forge'}),
  RELAY_SECRETS: JSON.stringify({root: 'fake-root-relay-secret', forge: 'fake-forge-relay-secret'}),
  BRIDGE_TOKEN: 'fake-bridge-token-0123456789abcdef',
}

export function fakeEnv(
  overrides: Partial<Record<SecretName, string | undefined>> = {},
  bindings: Partial<Pick<Env, 'BRIDGE_KV' | 'RELAY_GATE' | 'INBOX_QUEUE'>> = {},
): Env {
  return {
    ...FAKE_SECRETS,
    ...overrides,
    BRIDGE_KV: bindings.BRIDGE_KV ?? ({} as KVNamespace),
    RELAY_GATE: bindings.RELAY_GATE ?? fakeGate().namespace,
    INBOX_QUEUE: bindings.INBOX_QUEUE ?? fakeInboxQueue().namespace,
  }
}

export const fakeCtx = {waitUntil: () => {}, passThroughOnException: () => {}, props: {}} as unknown as ExecutionContext

/** A ctx whose waitUntil promises can be awaited, so tests see the delivery they triggered. */
export function trackingCtx() {
  const promises: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => promises.push(promise),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext
  return {ctx, promises, drain: () => Promise.all(promises)}
}
