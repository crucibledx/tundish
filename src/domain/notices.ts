import type {Workstream} from './workstreams'

const capitalize = (ws: Workstream): string => ws.charAt(0).toUpperCase() + ws.slice(1)

/** The exact notice strings of D1 and D2 (AC-32). */
export const NOTICES = {
  /** Instant ack for a top-level message, a reply in its thread, posted as soon as the message is routed. */
  instantAck: (ws: Workstream): string => `Got it, routed to ${capitalize(ws)}. It will answer here.`,
  /** The directive or claim named a workstream with no relay; posted only after a 2xx to the fallback. */
  notConnected: (ws: Workstream, target: Workstream): string =>
    `${capitalize(ws)} is not connected yet; sent to ${capitalize(target)}.`,
  /** D2, when an envelope is first stored as pending. */
  retrying: (ws: Workstream): string => `Could not reach ${capitalize(ws)} yet, retrying.`,
  /** The relay gate refused: hourly budget held, sent after the next UTC hour. */
  hold: (ws: Workstream, retryAt: string): string =>
    `${capitalize(ws)} is at its hourly limit; this will be sent after ${retryAt.slice(11, 13)}:00 UTC.`,
  /** D2, when the bridge gives up. */
  giveUp: (ws: Workstream): string => `Could not deliver this to ${capitalize(ws)}. The maintainers have been told.`,
  /** One top-level alert in the first root channel, at most one per workstream per hour. */
  alert: (count: number, ws: Workstream): string =>
    `Slack bridge: could not deliver ${count} message(s) to ${capitalize(ws)}. Check its relay.`,
} as const

/** D1: a thread reply's ack, once its relay accepts it. */
export const RELAY_ACCEPTED_REACTION = 'eyes'

/**
 * Added to the instant ack once the fast-lane runner's run for the message has finished cleanly, so the thread shows
 * it was handled without a second text reply. Distinct from RELAY_ACCEPTED_REACTION, which means something else.
 */
export const PICKED_UP_REACTION = 'white_check_mark'
