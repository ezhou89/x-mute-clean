import { describe, expect, it } from 'vitest'
import { computeScore } from '../src/scoring/score.js'
import { DEFAULT_SCORING_THRESHOLDS, DEFAULT_SCORING_WEIGHTS } from '../src/scoring/defaults.js'
import { replyLatencySeconds, snowflakeToDate } from '../src/scoring/snowflake.js'
import { textHash } from '../src/scoring/text-hash.js'

describe('snowflakeToDate', () => {
  it('decodes a known snowflake roughly to its era', () => {
    // Twitter epoch snowflake for ~2010+; id with ms offset
    const id = ((BigInt(1_609_459_200_000 - 1_288_834_974_657) << 22n)).toString() // ~2021-01-01
    const d = snowflakeToDate(id)
    expect(d).not.toBeNull()
    expect(d!.getUTCFullYear()).toBe(2021)
  })

  it('returns null for garbage', () => {
    expect(snowflakeToDate('not-a-number')).toBeNull()
  })
})

describe('replyLatencySeconds', () => {
  it('returns seconds between parent and reply', () => {
    const parent = new Date('2026-10-01T12:00:00.000Z')
    const reply = new Date('2026-10-01T12:00:25.000Z')
    expect(replyLatencySeconds(reply, parent)).toBe(25)
  })

  it('returns null when parent is missing', () => {
    expect(replyLatencySeconds(new Date(), null)).toBeNull()
  })
})

describe('textHash', () => {
  it('is stable for equivalent normalized text', () => {
    expect(textHash('Reset PLS!!!')).toBe(textHash('reset pls'))
  })

  it('differs for different phrases', () => {
    expect(textHash('reset pls')).not.toBe(textHash('codex reset'))
  })
})

describe('computeScore', () => {
  const w = DEFAULT_SCORING_WEIGHTS
  const t = DEFAULT_SCORING_THRESHOLDS

  it('reviews on a broad phrase alone (conservative defaults)', () => {
    const r = computeScore(
      {
        phraseMatched: true,
        phraseTier: 'broad',
        authorDuplicate: false,
        swarmDuplicate: false,
        crossRod: false,
        fastReply: false,
      },
      w,
      t,
    )
    expect(r.score).toBe(1)
    expect(r.decision).toBe('review')
    expect(r.phraseTier).toBe('broad')
  })

  it('auto-mutes on a sharp phrase alone', () => {
    const r = computeScore(
      {
        phraseMatched: true,
        phraseTier: 'sharp',
        authorDuplicate: false,
        swarmDuplicate: false,
        crossRod: false,
        fastReply: false,
      },
      w,
      t,
    )
    expect(r.score).toBe(w.phraseMatchSharp)
    expect(r.decision).toBe('mute')
    expect(r.phraseTier).toBe('sharp')
  })

  it('auto-mutes when broad phrase + strong signal reach mute threshold', () => {
    const r = computeScore(
      {
        phraseMatched: true,
        phraseTier: 'broad',
        authorDuplicate: true,
        swarmDuplicate: false,
        crossRod: false,
        fastReply: false,
      },
      w,
      t,
    )
    expect(r.score).toBe(3)
    expect(r.decision).toBe('mute')
  })

  it('ignores when no phrase matched', () => {
    const r = computeScore(
      {
        phraseMatched: false,
        phraseTier: 'broad',
        authorDuplicate: true,
        swarmDuplicate: true,
        crossRod: true,
        fastReply: true,
      },
      w,
      t,
    )
    expect(r.decision).toBe('ignore')
  })
})
