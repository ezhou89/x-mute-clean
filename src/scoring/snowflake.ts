/** Twitter/X snowflake epoch (ms). */
const EPOCH_MS = 1_288_834_974_657

/** Extract created-at from a snowflake status id. Returns null if unusable. */
export function snowflakeToDate(id: string): Date | null {
  try {
    const n = BigInt(id)
    if (n <= 0n) return null
    return new Date(Number((n >> 22n) + BigInt(EPOCH_MS)))
  } catch {
    return null
  }
}

/** Seconds from parent snowflake/ISO time to reply time. Null if either missing. */
export function replyLatencySeconds(
  replyCreatedAt: Date | null,
  parentCreatedAt: Date | null,
): number | null {
  if (!replyCreatedAt || !parentCreatedAt) return null
  const sec = (replyCreatedAt.getTime() - parentCreatedAt.getTime()) / 1000
  if (!Number.isFinite(sec) || sec < 0) return null
  return sec
}
