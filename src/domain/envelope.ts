import type {HumanMessage, MessageKind} from './slack-event'
import type {Workstream} from './workstreams'

export const MAX_TEXT_CHARS = 16_000
export const TRUNCATION_MARKER = '… [truncated, see the Slack thread]'

/** The cap counts Unicode characters, so a surrogate pair is never split at the boundary. */
function capText(text: string): string {
  const chars = Array.from(text)
  return chars.length > MAX_TEXT_CHARS ? chars.slice(0, MAX_TEXT_CHARS).join('') + TRUNCATION_MARKER : text
}

/** The relay body: exactly these keys, in this order, `source` first so text can never fake it (AC-27). */
export type Envelope = {
  source: 'crucible-bridge'
  kind: MessageKind
  ws: Workstream
  channel: string
  ts: string
  thread_ts: string
  user: string
  user_name: string
  text: string
}

export function relayEnvelope(
  message: HumanMessage,
  routing: {ws: Workstream; kind: MessageKind},
  userName: string,
): Envelope {
  const text = message.text ?? ''
  return {
    source: 'crucible-bridge',
    kind: routing.kind,
    ws: routing.ws,
    channel: message.channel,
    ts: message.ts,
    thread_ts: message.thread_ts ?? message.ts,
    user: message.user,
    user_name: userName,
    text: capText(text),
  }
}
