import { createHash } from 'node:crypto'
import { normalize } from '../matcher/normalize.js'

/** Stable hash of normalized token sequence for duplicate detection. */
export function textHash(text: string): string {
  const tokens = normalize(text)
  const body = tokens.join(' ')
  return createHash('sha256').update(body).digest('hex')
}
