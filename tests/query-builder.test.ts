import { describe, expect, it } from 'vitest'
import type { WatchedAccountRule } from '../src/config/schema.js'
import { MAX_QUERY_LENGTH, buildQueries } from '../src/query-builder/build.js'

function rule(
  username: string,
  keywords: string[],
  exclude: string[] = [],
  sharp: string[] = [],
): WatchedAccountRule {
  return { username, keywords, exclude, sharp, action: 'mute' }
}

describe('buildQueries', () => {
  it('builds a single query for one account', () => {
    const [group] = buildQueries([rule('exampleaccount', ['reset'])])
    expect(group?.query).toBe('(to:exampleaccount) (reset)')
    expect(group?.usernames).toEqual(['exampleaccount'])
  })

  it('packs accounts that share a keyword set into one query', () => {
    const groups = buildQueries([rule('alice', ['reset']), rule('bob', ['reset'])])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.query).toBe('(to:alice OR to:bob) (reset)')
  })

  it('separates accounts with different keyword sets', () => {
    const groups = buildQueries([rule('alice', ['reset']), rule('bob', ['banned'])])
    expect(groups).toHaveLength(2)
  })

  it('quotes multi-word keywords', () => {
    const [group] = buildQueries([rule('alice', ['re set'])])
    expect(group?.query).toBe('(to:alice) ("re set")')
  })

  it('ORs multiple keywords', () => {
    const [group] = buildQueries([rule('alice', ['reset', 'banned'])])
    expect(group?.query).toBe('(to:alice) (reset OR banned)')
  })

  it('never exceeds the query length limit', () => {
    const rules = Array.from({ length: 200 }, (_, i) => rule(`account${i}`, ['reset']))
    for (const group of buildQueries(rules)) {
      expect(group.query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
    }
  })

  it('covers every account exactly once when splitting', () => {
    const rules = Array.from({ length: 200 }, (_, i) => rule(`account${i}`, ['reset']))
    const covered = buildQueries(rules).flatMap((group) => group.usernames)
    expect(covered.sort()).toEqual(rules.map((r) => r.username).sort())
    expect(new Set(covered).size).toBe(rules.length)
  })

  it('returns no groups for no rules', () => {
    expect(buildQueries([])).toEqual([])
  })

  it('splits an overlong keyword list across queries for one account', () => {
    const keywords = Array.from({ length: 60 }, (_, i) => `keyword${i}longenoughtomatter`)
    const groups = buildQueries([rule('alice', keywords)])

    expect(groups.length).toBeGreaterThan(1)
    for (const group of groups) {
      expect(group.query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
      expect(group.usernames).toEqual(['alice'])
    }

    // Every keyword must still be watched somewhere.
    const covered = groups.flatMap((group) =>
      keywords.filter((keyword) => group.query.includes(keyword)),
    )
    expect(new Set(covered).size).toBe(keywords.length)
  })

  it('keeps every account covered when keywords are also split', () => {
    const keywords = Array.from({ length: 60 }, (_, i) => `keyword${i}longenoughtomatter`)
    const groups = buildQueries([rule('alice', keywords), rule('bob', keywords)])

    for (const group of groups) {
      expect(group.query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
    }
    expect(new Set(groups.flatMap((g) => g.usernames))).toEqual(new Set(['alice', 'bob']))
  })

  it('throws a clear error when a single keyword cannot fit', () => {
    expect(() => buildQueries([rule('alice', ['x'.repeat(600)])])).toThrow(/too long/)
  })
})

  it('appends exclusion phrases as negated terms when they fit', () => {
    const [group] = buildQueries([rule('alice', ['codex reset'], ['my codex reset', 'banked'])])
    expect(group?.query).toBe('(to:alice) ("codex reset") -"my codex reset" -banked')
  })

  it('groups separately when exclude lists differ', () => {
    const groups = buildQueries([
      rule('alice', ['reset'], ['banked']),
      rule('bob', ['reset'], []),
    ])
    expect(groups).toHaveLength(2)
  })

  it('omits query-side exclusions when they cannot fit, without dropping keywords', () => {
    const heavy = Array.from({ length: 40 }, (_, i) => `excludephrase${i}longenoughtomatter`)
    const [group] = buildQueries([rule('alice', ['reset'], heavy)])
    expect(group?.query).toContain('(reset)')
    expect(group?.query).not.toContain('-excludephrase')
    expect(group!.query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
  })

