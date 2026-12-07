import type { WatchedAccountRule } from '../config/schema.js'

export const MAX_QUERY_LENGTH = 512

export interface QueryGroup {
  usernames: string[]
  query: string
}

function term(phrase: string): string {
  return phrase.includes(' ') ? `"${phrase}"` : phrase
}

function keywordClause(keywords: string[]): string {
  return `(${keywords.map(term).join(' OR ')})`
}

function excludeClause(exclude: string[]): string {
  if (exclude.length === 0) return ''
  // X recent-search supports -word and -"exact phrase". Local matching remains
  // authoritative — this is a lossy read saver when the full clause fits.
  return ` ${exclude.map((phrase) => `-${term(phrase)}`).join(' ')}`
}

function render(usernames: string[], keywords: string[], exclude: string[]): string {
  const accounts = usernames.map((username) => `to:${username}`).join(' OR ')
  return `(${accounts}) ${keywordClause(keywords)}${excludeClause(exclude)}`
}

/**
 * Groups rules by identical keyword+exclude sets, then packs each group's
 * accounts into as few queries as fit within MAX_QUERY_LENGTH. Every account
 * appears exactly once per keyword chunk, and no emitted query exceeds
 * MAX_QUERY_LENGTH.
 *
 * Exclusion phrases are appended as `-"phrase"` / `-word` when the full
 * exclusion clause still fits for that chunk. If it does not, the query is
 * emitted without query-side exclusions (local `exclude` matching still
 * applies). Partial query-side exclusion lists are never emitted.
 *
 * When one account's own keyword list is too long to fit in a single query,
 * the keywords are split across several queries for that account rather than
 * emitting an over-length query the X API would reject. Dropping coverage
 * silently is the worst failure this module can have.
 */
export function buildQueries(rules: WatchedAccountRule[]): QueryGroup[] {
  const byPhraseSet = new Map<string, { keywords: string[]; exclude: string[]; usernames: string[] }>()

  for (const rule of rules) {
    const exclude = [...rule.exclude]
    const key = JSON.stringify({
      keywords: [...rule.keywords].sort(),
      exclude: [...exclude].sort(),
    })
    const existing = byPhraseSet.get(key)
    if (existing) {
      existing.usernames.push(rule.username)
    } else {
      byPhraseSet.set(key, { keywords: rule.keywords, exclude, usernames: [rule.username] })
    }
  }

  const groups: QueryGroup[] = []

  for (const { keywords, exclude, usernames } of byPhraseSet.values()) {
    const worstCase = usernames.reduce((a, b) => (a.length >= b.length ? a : b))
    const longestKeyword = keywords.reduce((a, b) => (a.length >= b.length ? a : b))
    const queryExclude = excludeForQuery(worstCase, longestKeyword, exclude)

    for (const chunk of chunkKeywords(worstCase, keywords, queryExclude)) {
      let batch: string[] = []
      for (const username of usernames) {
        const candidate = [...batch, username]
        if (batch.length > 0 && render(candidate, chunk, queryExclude).length > MAX_QUERY_LENGTH) {
          groups.push({ usernames: batch, query: render(batch, chunk, queryExclude) })
          batch = [username]
        } else {
          batch = candidate
        }
      }
      if (batch.length > 0) {
        groups.push({ usernames: batch, query: render(batch, chunk, queryExclude) })
      }
    }
  }

  return groups
}

/** Full exclude clause if a one-keyword query still fits; otherwise []. */
function excludeForQuery(username: string, sampleKeyword: string, exclude: string[]): string[] {
  if (exclude.length === 0) return []
  if (render([username], [sampleKeyword], exclude).length <= MAX_QUERY_LENGTH) return exclude
  return []
}

/**
 * Splits a keyword list so each chunk renders within MAX_QUERY_LENGTH for the
 * given username (with the already-decided query-side exclude list).
 */
function chunkKeywords(username: string, keywords: string[], queryExclude: string[]): string[][] {
  const chunks: string[][] = []
  let chunk: string[] = []

  for (const keyword of keywords) {
    const candidate = [...chunk, keyword]
    if (chunk.length > 0 && render([username], candidate, queryExclude).length > MAX_QUERY_LENGTH) {
      chunks.push(chunk)
      chunk = [keyword]
    } else {
      chunk = candidate
    }
    if (chunk.length === 1 && render([username], chunk, queryExclude).length > MAX_QUERY_LENGTH) {
      throw new Error(
        `Keyword "${keyword}" is too long to query for @${username} ` +
          `(limit ${MAX_QUERY_LENGTH} characters). Shorten it in rules.yaml.`,
      )
    }
  }

  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}
