import {describe, expect, test} from 'bun:test'

import {route, ROUTE_VIAS} from '@domain/route'
import type {HumanMessage} from '@domain/slack-event'
import {type Workstream, WORKSTREAMS} from '@domain/workstreams'

const CHANNEL_MAP: Record<string, Workstream> = {C000TEST: 'root', C000TEST2: 'forge'}
const ALL = new Set<Workstream>(WORKSTREAMS)
const WITHOUT_EMBER = new Set<Workstream>(['root', 'forge', 'other'])
const BOT = 'U000BOT'

const message = (fields: Record<string, unknown> = {}): HumanMessage =>
  ({
    type: 'message',
    channel: 'C000TEST',
    user: 'U000TEST',
    ts: '1764092400.000100',
    text: 'fake message text',
    ...fields,
  }) as HumanMessage

/** A reply in the thread rooted at 1764092000.000100. */
const reply = (fields: Record<string, unknown> = {}) =>
  message({ts: '1764092400.000200', thread_ts: '1764092000.000100', ...fields})

describe('route (AC-20 to AC-23, AC-25)', () => {
  describe('kind', () => {
    test('a message without thread_ts is top', () => {
      expect(route(message(), CHANNEL_MAP, undefined, ALL).kind).toBe('top')
    })
    test('a message whose thread_ts equals its ts is top', () => {
      expect(route(message({thread_ts: '1764092400.000100'}), CHANNEL_MAP, undefined, ALL).kind).toBe('top')
    })
    test('a message with a different thread_ts is a reply', () => {
      expect(route(reply(), CHANNEL_MAP, undefined, ALL).kind).toBe('reply')
    })
    test('a thread_broadcast is a reply', () => {
      const broadcast = message({subtype: 'thread_broadcast', thread_ts: '1764092000.000100'})
      expect(route(broadcast, CHANNEL_MAP, undefined, ALL).kind).toBe('reply')
    })
  })

  describe('channel fallback (AC-20)', () => {
    test("a plain top-level message goes to the channel's workstream, via channel", () => {
      expect(route(message(), CHANNEL_MAP, undefined, ALL)).toEqual({
        ws: 'root',
        kind: 'top',
        via: 'channel',
        unconnected: undefined,
      })
    })
    test('a plain message in the forge channel goes to forge', () => {
      expect(route(message({channel: 'C000TEST2'}), CHANNEL_MAP, undefined, ALL).ws).toBe('forge')
    })
    test('an unclaimed reply goes to the channel', () => {
      expect(route(reply(), CHANNEL_MAP, undefined, ALL)).toMatchObject({ws: 'root', via: 'channel'})
    })
    test('a message without text goes to the channel', () => {
      expect(route(message({text: undefined}), CHANNEL_MAP, undefined, ALL).via).toBe('channel')
    })
  })

  describe('directives (AC-21, AC-22)', () => {
    test.each([
      ['forge: hello', 'forge'],
      ['EMBER: hello', 'ember'],
      ['  other: hello', 'other'],
      ['root:hello', 'root'],
    ])('the prefix %j routes there, via prefix', (text, ws) => {
      expect(route(message({text}), CHANNEL_MAP, undefined, ALL)).toMatchObject({ws, via: ROUTE_VIAS.PREFIX})
    })
    test.each([
      ['<@U000BOT> ember: hello', 'ember'],
      ['<@U000BOT|tundish> forge, hello', 'forge'],
      ['<@U000BOT> OTHER: hello', 'other'],
    ])('the mention %j routes there, via mention', (text, ws) => {
      expect(route(message({text}), CHANNEL_MAP, undefined, ALL, BOT)).toMatchObject({ws, via: ROUTE_VIAS.MENTION})
    })
    test.each([
      ['<@U000BOT> other than that, no', 'a mention whose word has no colon or comma'],
      ['<@U000BOT> hello forge: no', 'a mention with no workstream word after it'],
      ['@root: no', 'a prefix that is not at the start'],
    ])('%s routes like plain text (%s)', (text) => {
      expect(route(message({text}), CHANNEL_MAP, undefined, ALL, BOT)).toMatchObject({ws: 'root', via: 'channel'})
    })
    test('a mention is not a directive without the bot user id', () => {
      expect(route(message({text: '<@U000BOT> ember: hi'}), CHANNEL_MAP, undefined, ALL)).toMatchObject({
        ws: 'root',
        via: 'channel',
      })
    })
    test('a directive beats the thread claim', () => {
      expect(route(reply({text: 'forge: look'}), CHANNEL_MAP, 'ember', ALL)).toMatchObject({
        ws: 'forge',
        via: 'prefix',
      })
    })
    test('a directive in a reply routes that message only', () => {
      const decision = route(reply({text: 'ember: one off'}), CHANNEL_MAP, 'forge', ALL)
      expect(decision).toMatchObject({ws: 'ember', kind: 'reply', via: 'prefix'})
    })
    test('the text is never altered', () => {
      const text = 'forge: keep  me   verbatim'
      expect(message({text}).text).toBe(text)
    })
  })

  describe('thread claim (AC-23)', () => {
    test('a reply in a claimed thread goes to the claimer, via thread', () => {
      expect(route(reply(), CHANNEL_MAP, 'forge', ALL)).toEqual({
        ws: 'forge',
        kind: 'reply',
        via: 'thread',
        unconnected: undefined,
      })
    })
    test('the claim beats the channel', () => {
      expect(route(reply({channel: 'C000TEST2'}), CHANNEL_MAP, 'ember', ALL)).toMatchObject({
        ws: 'ember',
        via: 'thread',
      })
    })
  })

  describe('unconnected workstreams (AC-25)', () => {
    test('a directive naming an unconnected workstream falls through to the channel with unconnected set', () => {
      expect(route(message({text: 'ember: hi'}), CHANNEL_MAP, undefined, WITHOUT_EMBER)).toEqual({
        ws: 'root',
        kind: 'top',
        via: 'channel',
        unconnected: 'ember',
      })
    })
    test('a reply whose claimer lost its relay routes by channel with unconnected set', () => {
      expect(route(reply(), CHANNEL_MAP, 'ember', WITHOUT_EMBER)).toEqual({
        ws: 'root',
        kind: 'reply',
        via: 'channel',
        unconnected: 'ember',
      })
    })
    test('a directive naming an unconnected workstream in a claimed thread routes by thread', () => {
      expect(route(reply({text: 'ember: hi'}), CHANNEL_MAP, 'forge', WITHOUT_EMBER)).toEqual({
        ws: 'forge',
        kind: 'reply',
        via: 'thread',
        unconnected: 'ember',
      })
    })
    test('a connected directive clears no unconnected flag', () => {
      expect(route(reply({text: 'forge: hi'}), CHANNEL_MAP, 'ember', WITHOUT_EMBER)).toEqual({
        ws: 'forge',
        kind: 'reply',
        via: 'prefix',
        unconnected: undefined,
      })
    })
  })

  test('an unmapped channel is a programming error, not a route', () => {
    expect(() => route(message({channel: 'C000TESTUNMAPPED'}), CHANNEL_MAP, undefined, ALL)).toThrow()
  })
})
