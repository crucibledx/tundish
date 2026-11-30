import {z} from 'zod'

import type {ConfigResult} from '@domain/config'
import {WORKSTREAMS} from '@domain/workstreams'
import {bearerToken, constantTimeEqual} from '@infrastructure/auth'
import type {RelayGateClient} from '@infrastructure/gate-client'

const reserveBody = z.object({ws: z.enum(WORKSTREAMS)})

export type ReserveDeps = {config: ConfigResult; gate: RelayGateClient; now: () => number}

export type ReserveResponse =
  | {status: 200; body: {ok: true}}
  | {status: 400; body: {ok: false; error: 'invalid_body' | 'not_connected'}}
  | {status: 401; body: {ok: false; error: 'unauthorized'}}
  | {status: 429; body: {ok: false; retry_at: string}}
  | {status: 503; body: {ok: false; error: string}}

/** Root reserves from the shared hourly budget before each delivery it makes to a project relay (AC-43, D8). */
export async function reserveRelay(
  bodyText: string | undefined,
  authorization: string | null,
  {config, gate, now}: ReserveDeps,
): Promise<ReserveResponse> {
  if (!config.ok) return {status: 503, body: {ok: false, error: `${config.invalid} is invalid`}}
  const {relayUrls, bridgeToken} = config.config

  const token = bearerToken(authorization)
  if (token === undefined || !(await constantTimeEqual(token, bridgeToken))) {
    return {status: 401, body: {ok: false, error: 'unauthorized'}}
  }

  let raw: unknown
  try {
    raw = JSON.parse(bodyText ?? '')
  } catch {
    return {status: 400, body: {ok: false, error: 'invalid_body'}}
  }
  const body = reserveBody.safeParse(raw)
  if (!body.success) return {status: 400, body: {ok: false, error: 'invalid_body'}}
  if (!Object.hasOwn(relayUrls, body.data.ws)) return {status: 400, body: {ok: false, error: 'not_connected'}}

  try {
    const result = await gate.reserve(body.data.ws, now())
    return result.ok ? {status: 200, body: {ok: true}} : {status: 429, body: {ok: false, retry_at: result.retry_at}}
  } catch {
    return {status: 503, body: {ok: false, error: 'gate_unavailable'}}
  }
}
