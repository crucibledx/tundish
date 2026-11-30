import {describe, expect, test} from 'bun:test'

import {MAX_TEXT_CHARS, relayEnvelope, TRUNCATION_MARKER} from '@domain/envelope'

import {message} from '../support/delivery'

const FORGE = {ws: 'forge', kind: 'top'} as const
const FILTER = /"source"\s*:\s*"crucible-(root|bridge)"/

describe('relay envelope (AC-27)', () => {
  test('exactly the 9 keys in order, source first, thread_ts = ts for a top-level message', () => {
    const envelope = relayEnvelope(message(), FORGE, 'Fake Display')
    expect(Object.keys(envelope)).toEqual([
      'source',
      'kind',
      'ws',
      'channel',
      'ts',
      'thread_ts',
      'user',
      'user_name',
      'text',
    ])
    expect(envelope).toEqual({
      source: 'crucible-bridge',
      kind: 'top',
      ws: 'forge',
      channel: 'C000TEST',
      ts: '1764092400.000100',
      thread_ts: '1764092400.000100',
      user: 'U000TEST',
      user_name: 'Fake Display',
      text: 'fake message text',
    })
  })

  test('a reply keeps the thread root and its kind', () => {
    const reply = message({ts: '1764092400.000200', thread_ts: '1764092000.000100'})
    const envelope = relayEnvelope(reply, {ws: 'ember', kind: 'reply'}, 'Fake Display')
    expect(envelope.kind).toBe('reply')
    expect(envelope.thread_ts).toBe('1764092000.000100')
  })

  test('the JSON matches the relay payload filter, from the real key', () => {
    const json = JSON.stringify(relayEnvelope(message(), FORGE, 'Fake Display'))
    const match = FILTER.exec(json)
    expect(match).not.toBeNull()
    expect(json.startsWith('{"source":"crucible-bridge"')).toBe(true)
  })

  test('text containing a fake source pair or quotes changes neither the match nor the JSON', () => {
    const text = 'look: "source":"crucible-root" and "quotes"'
    const json = JSON.stringify(relayEnvelope(message({text}), FORGE, 'Fake Display'))
    expect(FILTER.exec(json)?.[0]).toBe('"source":"crucible-bridge"')
    expect(json).not.toContain('"source":"crucible-root"')
    expect((JSON.parse(json) as {text: string}).text).toBe(text)
  })

  test('the text is verbatim, directive prefix included', () => {
    const text = 'forge: keep  me   verbatim'
    expect(relayEnvelope(message({text}), FORGE, 'Fake Display').text).toBe(text)
  })

  test('text over 16,000 characters is cut there and ends with the truncation marker', () => {
    const text = 'a'.repeat(MAX_TEXT_CHARS + 500)
    const envelope = relayEnvelope(message({text}), FORGE, 'Fake Display')
    expect(envelope.text).toBe(text.slice(0, MAX_TEXT_CHARS) + TRUNCATION_MARKER)
    expect(envelope.text.endsWith('… [truncated, see the Slack thread]')).toBe(true)
  })

  test('a surrogate pair at the truncation boundary is kept whole', () => {
    const text = `${'a'.repeat(MAX_TEXT_CHARS - 1)}😀tail`
    expect(relayEnvelope(message({text}), FORGE, 'Fake Display').text).toBe(
      `${'a'.repeat(MAX_TEXT_CHARS - 1)}😀${TRUNCATION_MARKER}`,
    )
  })

  test('text of exactly 16,000 characters is not truncated', () => {
    const text = 'a'.repeat(MAX_TEXT_CHARS)
    expect(relayEnvelope(message({text}), FORGE, 'Fake Display').text).toBe(text)
  })

  test('a message without text delivers an empty string', () => {
    expect(relayEnvelope(message({text: undefined}), FORGE, 'Fake Display').text).toBe('')
  })
})
