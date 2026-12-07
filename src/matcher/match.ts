import { normalize } from './normalize.js'

function containsSequence(tokens: string[], sequence: string[]): boolean {
  if (sequence.length === 0) return false
  for (let start = 0; start + sequence.length <= tokens.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (tokens[start + offset] !== sequence[offset]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/**
 * Returns the matched keyword exactly as written in config, or null.
 * Keywords are normalized with the same pipeline as the text, so a
 * multi-word keyword matches only across adjacent tokens.
 *
 * If any exclusion phrase matches (same semantics), the match is skipped and
 * null is returned — exclusions are checked before keywords so a text that
 * only hits an exclude phrase never surfaces as a keyword hit either.
 */
export function matchKeywords(
  text: string,
  keywords: string[],
  exclude: readonly string[] = [],
): string | null {
  const tokens = normalize(text)
  if (tokens.length === 0) return null

  for (const phrase of exclude) {
    if (containsSequence(tokens, normalize(phrase))) return null
  }

  for (const keyword of keywords) {
    if (containsSequence(tokens, normalize(keyword))) return keyword
  }
  return null
}
