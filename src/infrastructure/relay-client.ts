export type RelayResult =
  | {type: 'accepted'; status: number}
  /** 5xx, network error or timeout: retried, then pending. */
  | {type: 'retryable'; status?: number}
  /** 429: straight to pending, no retry. */
  | {type: 'ratelimited'}
  /** 401, 404, 413 and any other 4xx: give up at once. */
  | {type: 'permanent'; status: number}

export function classifyStatus(status: number): RelayResult {
  if (status >= 200 && status < 300) return {type: 'accepted', status}
  if (status === 429) return {type: 'ratelimited'}
  if (status >= 500) return {type: 'retryable', status}
  return {type: 'permanent', status}
}

/**
 * One relay attempt with its X-Webhook-Secret (AC-28), times out after `timeoutMs`. Redirects are never followed:
 * the secret and the body go only to the configured URL, and a 3xx is the permanent response it is.
 */
export async function postRelay(
  fetchImpl: typeof fetch,
  url: string,
  secret: string,
  body: string,
  timeoutMs: number,
): Promise<RelayResult> {
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Webhook-Secret': secret},
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    })
    return classifyStatus(response.status)
  } catch {
    return {type: 'retryable'}
  }
}
