import {type HumanMessage, MESSAGE_KINDS, type MessageKind, messageKind} from './slack-event'
import {type Workstream, WORKSTREAMS} from './workstreams'

export const ROUTE_VIAS = {PREFIX: 'prefix', MENTION: 'mention', THREAD: 'thread', CHANNEL: 'channel'} as const
export type RouteVia = (typeof ROUTE_VIAS)[keyof typeof ROUTE_VIAS]

/** The channel fallback, also the decision when a reply's thread-map read fails (AC-24, design step 7). */
export function channelRoute(message: HumanMessage, channelMap: Record<string, Workstream>): RouteDecision {
  const channelWs = channelMap[message.channel]
  if (channelWs === undefined) throw new Error('route called for a channel the filter did not map')
  return {ws: channelWs, kind: messageKind(message), via: ROUTE_VIAS.CHANNEL}
}

export type RouteDecision = {
  ws: Workstream
  kind: MessageKind
  via: RouteVia
  /** A directive or the thread owner named this workstream, but it has no relay; the note names it (AC-25). */
  unconnected?: Workstream
}

const WS_WORD = WORKSTREAMS.join('|')
const PREFIX_DIRECTIVE = new RegExp(`^(${WS_WORD})\\s*:`, 'i')

/** A `ws:` prefix, or a `@bot ws:` / `@bot ws,` mention; the separator keeps "@Tundish other than that" plain. */
function directive(text: string, botUserId?: string): {ws: Workstream; via: RouteVia} | undefined {
  const trimmed = text.trimStart()
  const prefix = PREFIX_DIRECTIVE.exec(trimmed)
  if (prefix?.[1] !== undefined) return {ws: prefix[1].toLowerCase() as Workstream, via: ROUTE_VIAS.PREFIX}
  if (botUserId === undefined) return undefined
  const mention = new RegExp(`^<@${botUserId}(\\|[^>]*)?>\\s*(${WS_WORD})\\s*[:,]`, 'i').exec(trimmed)
  if (mention?.[2] !== undefined) return {ws: mention[2].toLowerCase() as Workstream, via: ROUTE_VIAS.MENTION}
  return undefined
}

/**
 * Where a message goes. First a directive naming a connected workstream, then the thread's claim, then the channel.
 * A directive or claim naming an unconnected workstream falls through and is reported in `unconnected`; a directive
 * in a reply routes that message only and never changes the claim.
 */
export function route(
  message: HumanMessage,
  channelMap: Record<string, Workstream>,
  claimed: Workstream | undefined,
  connected: ReadonlySet<Workstream>,
  botUserId?: string,
): RouteDecision {
  const kind = messageKind(message)
  let unconnected: Workstream | undefined

  const asked = directive(message.text ?? '', botUserId)
  if (asked !== undefined) {
    if (connected.has(asked.ws)) return {ws: asked.ws, kind, via: asked.via}
    unconnected = asked.ws
  }
  if (kind === MESSAGE_KINDS.REPLY && claimed !== undefined) {
    if (connected.has(claimed)) return {ws: claimed, kind, via: ROUTE_VIAS.THREAD, unconnected}
    unconnected = unconnected ?? claimed
  }
  return {...channelRoute(message, channelMap), unconnected}
}
