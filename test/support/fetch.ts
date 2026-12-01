export type FetchCall = {url: string; init?: RequestInit}

/** Replaces globalThis.fetch, records every call, and routes by URL; restore() puts the real fetch back. */
export function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FetchCall = {url: String(input), init}
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return {calls, restore: () => (globalThis.fetch = original)}
}

/** The ts Slack gives every message the fake chat.postMessage posts. */
export const POSTED_TS = '1764092401.000900'

/** Everything answers 200; users.info answers with a display and a real name, chat.postMessage with a ts. */
export function okFetch(call: FetchCall): Response {
  if (call.url.includes('slack.com/api/users.info')) {
    return Response.json({ok: true, user: {profile: {display_name: 'Fake Display', real_name: 'Fake Real'}}})
  }
  if (call.url.includes('slack.com/api/chat.postMessage')) return Response.json({ok: true, ts: POSTED_TS})
  if (call.url.includes('slack.com/api/')) return Response.json({ok: true})
  return new Response('{}', {status: 200})
}

/** The relay POSTs of a stubbed fetch, with the parsed envelope body. */
export function relayPosts(calls: FetchCall[]): {init?: RequestInit; body: Record<string, unknown>}[] {
  return calls
    .filter((call) => !call.url.includes('slack.com'))
    .map((call) => ({init: call.init, body: JSON.parse(String(call.init?.body)) as Record<string, unknown>}))
}

/** The Slack Web API calls of a stubbed fetch: method, and the parsed body for POSTs. */
export function slackCalls(calls: FetchCall[]): {method: string; url: string; body: Record<string, unknown> | null}[] {
  return calls
    .filter((call) => call.url.includes('slack.com/api/'))
    .map((call) => ({
      method: call.url.split('slack.com/api/')[1]?.split('?')[0] ?? '',
      url: call.url,
      body: call.init?.body === undefined ? null : (JSON.parse(String(call.init.body)) as Record<string, unknown>),
    }))
}
