import {z} from 'zod'

const SLACK_API = 'https://slack.com/api'
const USER_TIMEOUT_MS = 3_000

/** A chat.postMessage answer; the ts is what a later reactions.add on the posted message needs. */
const posted = z.object({ts: z.string().regex(/^\d{1,10}\.\d{1,9}$/)})

/** Untrusted boundary input: only an ok users.info with string names counts as a good answer. */
const usersInfo = z.object({
  ok: z.boolean(),
  user: z
    .object({profile: z.object({display_name: z.string().optional(), real_name: z.string().optional()}).optional()})
    .optional(),
})

/** Names are cached for the life of the isolate, so a busy thread costs one users.info per user. */
const userNameCache = new Map<string, string>()

/** Test hook: the isolate cache is process-global under `bun test`. */
export function clearUserNameCache(): void {
  userNameCache.clear()
}

export type SlackClient = {
  /**
   * A thread reply when threadTs is set, else a top-level post, resolving to the posted message's ts (undefined when
   * Slack's answer carries none). Throws on failure; callers log, never retry.
   */
  postMessage(channel: string, text: string, threadTs?: string): Promise<string | undefined>
  addReaction(channel: string, ts: string, name: string): Promise<void>
  /**
   * Display name, else real name, else the user id when users.info fails or times out (AC-33). A failing call is
   * reported once through onFailure, so the caller logs it like any failing Slack call (AC-32).
   */
  userName(userId: string, onFailure?: () => void): Promise<string>
}

/** The Slack Web API with the bot token; every call times out after 3 s. */
export function webApiClient(token: string, fetchImpl: typeof fetch = fetch, timeoutMs = USER_TIMEOUT_MS): SlackClient {
  const call = async (method: string, body: Record<string, string>): Promise<unknown> => {
    const response = await fetchImpl(`${SLACK_API}/${method}`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8'},
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const result = (await response.json()) as {ok?: boolean; error?: string}
    if (!response.ok || result.ok !== true) throw new Error(`slack ${method} failed: ${result.error ?? 'http'}`)
    return result
  }

  return {
    postMessage: async (channel, text, threadTs) => {
      const result = await call(
        'chat.postMessage',
        threadTs === undefined ? {channel, text} : {channel, text, thread_ts: threadTs},
      )
      const parsed = posted.safeParse(result)
      return parsed.success ? parsed.data.ts : undefined
    },
    addReaction: async (channel, ts, name) => {
      await call('reactions.add', {channel, timestamp: ts, name})
    },
    userName: async (userId, onFailure) => {
      const cached = userNameCache.get(userId)
      if (cached !== undefined) return cached
      let failed = true
      try {
        const response = await fetchImpl(`${SLACK_API}/users.info?user=${encodeURIComponent(userId)}`, {
          headers: {Authorization: `Bearer ${token}`},
          signal: AbortSignal.timeout(timeoutMs),
        })
        const parsed = response.ok ? usersInfo.safeParse(await response.json()) : undefined
        if (parsed?.success === true && parsed.data.ok === true) {
          const profile = parsed.data.user?.profile
          const display = profile?.display_name ?? ''
          const real = profile?.real_name ?? ''
          const name = display !== '' ? display : real !== '' ? real : userId
          // Only a good answer is cached; a failed, slow or malformed users.info falls back to the user id (AC-33).
          failed = false
          userNameCache.set(userId, name)
          return name
        }
      } catch {
        // Fall through to the user id.
      }
      if (failed) onFailure?.()
      return userId
    },
  }
}
