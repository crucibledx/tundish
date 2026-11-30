/**
 * AC-38 fixture: prints the lines `GET /ledger` returns for fixed records, one JSON object per line, so the
 * `ledger-compat` CI job can feed them to factory-loop's `slack_usage.py` and compare its output. The records mix
 * `route` and `reply` lines, a record without `ws` (skipped by the feed) and one line on the next day (ignored by
 * the report's date), so the comparison proves top-level messages count and replies do not.
 *
 * Run: `bun scripts/ledger-compat.ts > ledger.jsonl`
 */
import {validateConfig} from '@domain/config'
import {readLedger} from '@application/read-ledger'
import type {LedgerReader} from '@infrastructure/message-store'

const TOKEN = 'fake-bridge-token-0123456789abcdef'

const record = (ts: string, overrides: Record<string, unknown> = {}) => {
  const at = `${new Date(Number(ts.split('.')[0]) * 1000).toISOString().slice(0, 19)}Z`
  return {
    key: `msg:${at.slice(0, 10)}:C000TEST:${ts}`,
    metadata: {
      at,
      event: 'route',
      id: `C000TEST:${ts}`,
      channel: 'C000TEST',
      ts,
      thread_ts: ts,
      user: 'U000TEST1',
      ws: 'root',
      ...overrides,
    },
  }
}

/** A Slack ts for a UTC ISO time, with a fixed sequence number for the fraction. */
const tsOf = (iso: string) => String(Date.parse(iso) / 1000) + '.000100'

// 2026-11-25: two top-level messages from U000TEST1, one from U000TEST2, one reply (not a run), one record from
// before routing shipped (no ws, skipped). 2026-11-26: one more top-level message, outside the report's day.
const records = [
  record(tsOf('2026-11-25T09:00:00Z')),
  record(tsOf('2026-11-25T10:00:00Z'), {user: 'U000TEST2'}),
  record(tsOf('2026-11-25T11:00:00Z')),
  record(tsOf('2026-11-25T12:00:00Z'), {event: 'reply', thread_ts: tsOf('2026-11-25T09:00:00Z')}),
  record(tsOf('2026-11-25T13:00:00Z'), {ws: undefined}), // pre-routing record
  record(tsOf('2026-11-26T11:00:00Z'), {user: 'U000TEST2'}),
]

const config = validateConfig({
  SLACK_SIGNING_SECRET: 'fake-signing-secret',
  SLACK_BOT_TOKEN: 'xoxb-fake',
  CHANNEL_MAP: JSON.stringify({C000TEST: 'root'}),
  RELAY_URLS: JSON.stringify({root: 'https://relay.test/root'}),
  RELAY_SECRETS: JSON.stringify({root: 'fake-root-relay-secret'}),
  BRIDGE_TOKEN: TOKEN,
})
if (!config.ok) throw new Error(`fixture config is invalid: ${config.invalid}`)

const reader: LedgerReader = {
  list: (prefix) => Promise.resolve(records.filter((record) => record.key.startsWith(prefix))),
}

const result = await readLedger(
  {authorization: `Bearer ${TOKEN}`, since: '2026-11-25T00:00:00Z'},
  {config, reader, now: () => new Date('2026-11-27T00:00:00Z')},
)
if (result.status !== 200) throw new Error(`the fixture read failed: ${JSON.stringify(result.body)}`)
for (const entry of result.body.entries) console.log(JSON.stringify(entry))
