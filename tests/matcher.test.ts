import { describe, expect, it } from 'vitest'
import { matchKeywords } from '../src/matcher/match.js'
import { normalize } from '../src/matcher/normalize.js'

const KEYWORDS = ['reset']

describe('normalize', () => {
  it('tokenizes on non-alphanumeric boundaries', () => {
    expect(normalize('Hello, world!')).toEqual(['hello', 'world'])
  })

  it('strips URLs before tokenizing', () => {
    expect(normalize('see https://example.com/reset-password now')).toEqual(['see', 'now'])
  })

  it('strips @mentions before tokenizing', () => {
    expect(normalize('@reset_dev nice post')).toEqual(['nice', 'post'])
  })

  it('removes zero-width characters inside words', () => {
    expect(normalize('res\u200Bet')).toEqual(['reset'])
  })

  it('folds diacritics', () => {
    expect(normalize('rëset')).toEqual(['reset'])
  })

  it('handles Turkish dotted capital I without locale surprises', () => {
    expect(normalize('İstanbul')).toEqual(['istanbul'])
  })

  it('splits CJK ideographs from adjacent Latin runs', () => {
    expect(normalize('一次reset')).toEqual(['一', '次', 'reset'])
    expect(normalize('reset了')).toEqual(['reset', '了'])
    expect(normalize('我需要一个reset')).toEqual(['我', '需', '要', '一', '个', 'reset'])
  })

  it('keeps Latin alphanumeric runs intact', () => {
    expect(normalize('preset resetting')).toEqual(['preset', 'resetting'])
  })
})

describe('matchKeywords', () => {
  const cases: Array<[string, string, string | null]> = [
    ['plain', 'reset', 'reset'],
    ['capitalized with punctuation', 'Reset!', 'reset'],
    ['shouting', 'RESET', 'reset'],
    ['diacritic', 'rëset', 'reset'],
    ['zero-width', 'res\u200Bet', 'reset'],
    ['embedded in longer word', 'preset', null],
    ['plural not listed', 'resets', null],
    ['url containing keyword', 'check example.com/reset-password', null],
    ['mention containing keyword', '@reset_dev nice post', null],
    ['documented gap: internal punctuation', 're-set', null],
    ['documented gap: cyrillic homoglyph', 'r\u0435set', null],
    ['documented false positive: quoting', 'why do people reply "reset"', 'reset'],
    ['CJK prefix glued to Latin', '一次reset', 'reset'],
    ['CJK phrase then Latin', '我需要一个reset', 'reset'],
    ['Latin then CJK suffix', 'reset了', 'reset'],
  ]

  for (const [name, input, expected] of cases) {
    it(name, () => {
      expect(matchKeywords(input, KEYWORDS)).toBe(expected)
    })
  }

  it('matches a multi-word keyword across adjacent tokens', () => {
    expect(matchKeywords('please re set the thing', ['re set'])).toBe('re set')
  })

  it('does not match a multi-word keyword when tokens are not adjacent', () => {
    expect(matchKeywords('re the set', ['re set'])).toBeNull()
  })

  it('returns the first matching keyword in config order', () => {
    expect(matchKeywords('ban and reset', ['reset', 'ban'])).toBe('reset')
  })

  it('returns null for empty text', () => {
    expect(matchKeywords('', KEYWORDS)).toBeNull()
  })

  it('still rejects Latin substrings inside longer Latin words', () => {
    expect(matchKeywords('preset', KEYWORDS)).toBeNull()
    expect(matchKeywords('resetting', KEYWORDS)).toBeNull()
  })

  it('splits Hangul syllables from adjacent Latin', () => {
    expect(matchKeywords('리셋reset please', KEYWORDS)).toBe('reset')
  })

  it('skips a keyword hit when an exclusion phrase also matches', () => {
    expect(
      matchKeywords('I used my codex reset yesterday', ['codex reset'], ['my codex reset', 'used my']),
    ).toBeNull()
  })

  it('still matches when exclusions are present but do not hit', () => {
    expect(matchKeywords('codex reset pls', ['codex reset'], ['my codex reset', 'banked'])).toBe(
      'codex reset',
    )
  })

  it('treats multi-word exclusions with the same tokenizer as keywords', () => {
    expect(matchKeywords('please reset — banked reset tomorrow', ['please reset'], ['banked'])).toBeNull()
  })

  it('defaults exclude to an empty list', () => {
    expect(matchKeywords('reset pls', ['reset pls'])).toBe('reset pls')
  })
})
