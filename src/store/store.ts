import { chmodSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { z } from 'zod'
import type { Clock } from '../clock.js'
import type { Action } from '../config/schema.js'

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), 'schema.sql')

/**
 * `state.db` holds OAuth tokens, so keep the database and its WAL sidecars
 * readable only by the owner. Windows does not support POSIX modes, and a
 * sidecar may not exist yet, so failures are ignored.
 */
function restrictToOwner(path: string): void {
  if (process.platform === 'win32') return
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      chmodSync(path + suffix, 0o600)
    } catch {
      // Missing sidecar or a filesystem without POSIX permissions.
    }
  }
}

export interface Tokens {
  accessToken: string
  refreshToken: string
  expiresAt: Date
  scopes: string[]
}

export interface MatchRecord {
  id: number
  tweetId: string
  spammerId: string
  spammerUsername: string
  watchedUserId: string
  keyword: string
  action: Action
  status: 'pending' | 'actioned' | 'skipped'
}

export interface NewMatch {
  tweetId: string
  spammerId: string
  spammerUsername: string
  watchedUserId: string
  keyword: string
  action: Action
}

interface MatchRow {
  id: number
  tweet_id: string
  spammer_id: string
  spammer_username: string
  watched_user_id: string
  keyword: string
  action: Action
  status: MatchRecord['status']
}

const breakdownSchema = z.record(z.string(), z.number())

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export class Store {
  private readonly db: Database.Database

  constructor(
    path: string,
    private readonly clock: Clock,
  ) {
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('busy_timeout = 5000')
    this.db.exec(readFileSync(SCHEMA_PATH, 'utf8'))
    restrictToOwner(path)
  }

  /**
   * The one place a SQL result gets its row type. SQLite does not check the
   * shape, so `T` must match the SELECT list; every read goes through here or
   * `rows` instead of casting at the call site.
   */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the SQL result type is asserted here by design; this helper is the single row-typing boundary
  private row<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.db.prepare<unknown[], T>(sql).get(...params)
  }

  private rows<T>(sql: string, ...params: unknown[]): T[] {
    return this.db.prepare<unknown[], T>(sql).all(...params)
  }

  /** For `SELECT COUNT(...) AS n` queries, which always return one row. */
  private count(sql: string, ...params: unknown[]): number {
    return this.row<{ n: number }>(sql, ...params)?.n ?? 0
  }

  close(): void {
    this.db.close()
  }

  saveTokens(tokens: Tokens): void {
    this.db
      .prepare(
        `INSERT INTO oauth_tokens (id, access_token, refresh_token, expires_at, scopes)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scopes = excluded.scopes`,
      )
      .run(
        tokens.accessToken,
        tokens.refreshToken,
        tokens.expiresAt.toISOString(),
        tokens.scopes.join(' '),
      )
  }

  getTokens(): Tokens | null {
    const row = this.row<{
      access_token: string
      refresh_token: string
      expires_at: string
      scopes: string
    }>('SELECT * FROM oauth_tokens WHERE id = 1')
    if (!row) return null
    return {
      accessToken: row.access_token,
      refreshToken: row.refresh_token,
      expiresAt: new Date(row.expires_at),
      scopes: row.scopes.split(' ').filter(Boolean),
    }
  }

  upsertWatchedAccount(username: string, userId: string): void {
    this.db
      .prepare(
        `INSERT INTO watched_accounts (username, user_id, last_verified_at)
         VALUES (?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET
           user_id = excluded.user_id,
           last_verified_at = excluded.last_verified_at`,
      )
      .run(username, userId, this.clock.now().toISOString())
  }

  getWatchedUserId(username: string): string | null {
    const row = this.row<{ user_id: string }>(
      'SELECT user_id FROM watched_accounts WHERE username = ?',
      username,
    )
    return row?.user_id ?? null
  }

  getSinceId(username: string): string | null {
    const row = this.row<{ since_id: string | null }>(
      'SELECT since_id FROM watched_accounts WHERE username = ?',
      username,
    )
    return row?.since_id ?? null
  }

  /** Monotonic: compares as BigInt so '10' correctly beats '9'. */
  advanceSinceId(username: string, candidate: string): void {
    const current = this.getSinceId(username)
    if (current !== null && BigInt(current) >= BigInt(candidate)) return
    this.db
      .prepare('UPDATE watched_accounts SET since_id = ? WHERE username = ?')
      .run(candidate, username)
  }

  /** Returns the existing row id if this tweet was already logged. */
  logMatch(match: NewMatch): number {
    const result = this.db
      .prepare(
        `INSERT INTO matches
           (tweet_id, spammer_id, spammer_username, watched_user_id, keyword, action, status, matched_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT(tweet_id) DO NOTHING`,
      )
      .run(
        match.tweetId,
        match.spammerId,
        match.spammerUsername,
        match.watchedUserId,
        match.keyword,
        match.action,
        this.clock.now().toISOString(),
      )
    if (result.changes > 0) return Number(result.lastInsertRowid)
    const existing = this.row<{ id: number }>(
      'SELECT id FROM matches WHERE tweet_id = ?',
      match.tweetId,
    )
    if (!existing) throw new Error(`match for tweet ${match.tweetId} was neither inserted nor found`)
    return existing.id
  }

  getPendingMatches(): MatchRecord[] {
    const rows = this.rows<MatchRow>('SELECT * FROM matches WHERE status = ? ORDER BY id', 'pending')
    return rows.map((row) => ({
      id: row.id,
      tweetId: row.tweet_id,
      spammerId: row.spammer_id,
      spammerUsername: row.spammer_username,
      watchedUserId: row.watched_user_id,
      keyword: row.keyword,
      action: row.action,
      status: row.status,
    }))
  }

  markActioned(matchId: number, userId: string, action: Action): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE matches SET status = 'actioned' WHERE id = ?").run(matchId)
      this.logAction(userId, action)
    })()
  }

  markSkipped(matchId: number): void {
    this.db.prepare("UPDATE matches SET status = 'skipped' WHERE id = ?").run(matchId)
  }

  /**
   * Re-actioning after an undo must clear `undone_at`. With DO NOTHING the row
   * would keep `undone_at` set forever, so `hasActioned` would keep returning
   * false and the poller would re-mute the same person every cycle, paying for
   * each write.
   */
  logAction(userId: string, action: Action): void {
    this.db
      .prepare(
        `INSERT INTO actioned_users (user_id, action, actioned_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           action = excluded.action,
           actioned_at = excluded.actioned_at,
           undone_at = NULL`,
      )
      .run(userId, action, this.clock.now().toISOString())
  }

  hasActioned(userId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM actioned_users WHERE user_id = ? AND undone_at IS NULL')
      .get(userId)
    return row !== undefined
  }

  countActionsSince(since: Date): number {
    return this.count(
      'SELECT COUNT(*) AS n FROM actioned_users WHERE actioned_at >= ?',
      since.toISOString(),
    )
  }

  setProtectedUsers(userIds: string[]): void {
    const insert = this.db.prepare(
      'INSERT INTO protected_users (user_id) VALUES (?) ON CONFLICT DO NOTHING',
    )
    this.db.transaction(() => {
      for (const id of userIds) insert.run(id)
    })()
  }

  isProtected(userId: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM protected_users WHERE user_id = ?').get(userId) !== undefined
    )
  }

  setFollowAllowlist(userIds: string[]): void {
    const now = this.clock.now().toISOString()
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM follow_allowlist').run()
      const insert = this.db.prepare(
        'INSERT INTO follow_allowlist (user_id, refreshed_at) VALUES (?, ?)',
      )
      for (const id of userIds) insert.run(id, now)
    })()
  }

  isFollowed(userId: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM follow_allowlist WHERE user_id = ?').get(userId) !== undefined
    )
  }

  /** When the follow allowlist was last written, or null if it never has been. */
  followAllowlistRefreshedAt(): Date | null {
    const row = this.row<{ refreshed_at: string | null }>(
      'SELECT MAX(refreshed_at) AS refreshed_at FROM follow_allowlist',
    )
    const value = row?.refreshed_at
    return value ? new Date(value) : null
  }

  recordSpend(costUsd: number): void {
    this.db
      .prepare(
        `INSERT INTO spend_ledger (utc_day, cost_usd) VALUES (?, ?)
         ON CONFLICT(utc_day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd`,
      )
      .run(utcDay(this.clock.now()), costUsd)
  }

  getSpendToday(): number {
    const row = this.row<{ cost_usd: number }>(
      'SELECT cost_usd FROM spend_ledger WHERE utc_day = ?',
      utcDay(this.clock.now()),
    )
    return row?.cost_usd ?? 0
  }

  enqueueBlock(matchId: number): void {
    this.db
      .prepare('INSERT INTO block_queue (match_id) VALUES (?) ON CONFLICT DO NOTHING')
      .run(matchId)
  }

  /**
   * True if the caller now holds the lease.
   *
   * One atomic UPSERT, never SELECT-then-write: two processes could both read
   * "no valid lease" before either wrote, and both would believe they hold it.
   * A wrapping transaction does not fix that either, since better-sqlite3
   * transactions are deferred and take no lock at BEGIN. The conditional
   * DO UPDATE makes the check and the write a single statement.
   */
  acquireLease(holder: string, ttlSeconds: number): boolean {
    const now = this.clock.now()
    const expires = new Date(now.getTime() + ttlSeconds * 1000).toISOString()
    const result = this.db
      .prepare(
        `INSERT INTO poller_lease (id, holder, expires_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           holder = excluded.holder,
           expires_at = excluded.expires_at
         WHERE poller_lease.holder = excluded.holder
            OR poller_lease.expires_at <= ?`,
      )
      .run(holder, expires, now.toISOString())
    return result.changes > 0
  }

  /**
   * All-or-nothing. Persisting tokens without the protected set would leave a
   * runnable install in which `undo` could unmute people the operator muted by
   * hand. better-sqlite3 nests these inner transactions as savepoints.
   */
  completeSetup(
    tokens: Tokens,
    protectedUserIds: string[],
    followingIds: string[],
    costUsd: number,
  ): void {
    this.db.transaction(() => {
      this.saveTokens(tokens)
      this.setProtectedUsers(protectedUserIds)
      this.setFollowAllowlist(followingIds)
      this.recordSpend(costUsd)
    })()
  }

  /**
   * User ids eligible to be unmuted, most recent first. Protected users —
   * mutes that existed before x-mute ran — are never included. Does NOT mark
   * anything undone: the caller must actually unmute each one (which can fail
   * partway through a batch) before calling `markUndone` for it. Marking the
   * whole batch up front would strand users who failed to unmute — invisible
   * to a retry (excluded by `undone_at IS NULL`) and to re-actioning
   * (`hasActioned` would report false while they are still muted).
   *
   * A non-positive or non-integer limit returns nothing — SQLite's `LIMIT -1`
   * means "unlimited", which would silently undo everything for `undo -1`.
   */
  listUndoableActions(limit: number): string[] {
    if (!Number.isInteger(limit) || limit < 1) return []
    const rows = this.rows<{ user_id: string }>(
      `SELECT user_id FROM actioned_users
       WHERE undone_at IS NULL
         AND action = 'mute'
         AND user_id NOT IN (SELECT user_id FROM protected_users)
       ORDER BY actioned_at DESC, user_id DESC
       LIMIT ?`,
      limit,
    )
    return rows.map((row) => row.user_id)
  }

  /** Call only after the corresponding unmute has actually succeeded. */
  markUndone(userId: string): void {
    this.db
      .prepare('UPDATE actioned_users SET undone_at = ? WHERE user_id = ?')
      .run(this.clock.now().toISOString(), userId)
  }

  getStatus(): {
    spendToday: number
    actionsLastHour: number
    pendingMatches: number
    queuedBlocks: number
  } {
    const since = new Date(this.clock.now().getTime() - 3_600_000)
    const queuedBlocks = this.count("SELECT COUNT(*) AS n FROM block_queue WHERE status = 'pending'")
    return {
      spendToday: this.getSpendToday(),
      actionsLastHour: this.countActionsSince(since),
      pendingMatches: this.getPendingMatches().length,
      queuedBlocks,
    }
  }

  decideBlock(matchId: number, approved: boolean): void {
    this.db
      .prepare('UPDATE block_queue SET status = ?, decided_at = ? WHERE match_id = ?')
      .run(approved ? 'approved' : 'rejected', this.clock.now().toISOString(), matchId)
  }

  // --- Phase 1 behavioral signals -----------------------------------------

  recordSeenReply(input: {
    tweetId: string
    authorId: string
    watchedUserId: string
    textHash: string
    parentTweetId: string | null
    replyCreatedAt: string | null
    parentCreatedAt: string | null
  }): void {
    this.db
      .prepare(
        `INSERT INTO seen_replies
           (tweet_id, author_id, watched_user_id, text_hash, parent_tweet_id,
            reply_created_at, parent_created_at, matched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tweet_id) DO NOTHING`,
      )
      .run(
        input.tweetId,
        input.authorId,
        input.watchedUserId,
        input.textHash,
        input.parentTweetId,
        input.replyCreatedAt,
        input.parentCreatedAt,
        this.clock.now().toISOString(),
      )
  }

  pruneSeenReplies(retentionDays: number): number {
    const cutoff = new Date(
      this.clock.now().getTime() - retentionDays * 86_400_000,
    ).toISOString()
    const result = this.db.prepare('DELETE FROM seen_replies WHERE matched_at < ?').run(cutoff)
    return result.changes
  }

  /** Same author previously posted the same normalized text (other tweet). */
  hasAuthorDuplicate(authorId: string, textHash: string, excludingTweetId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM seen_replies
         WHERE author_id = ? AND text_hash = ? AND tweet_id != ?
         LIMIT 1`,
      )
      .get(authorId, textHash, excludingTweetId)
    return row !== undefined
  }

  /** Distinct other authors who posted this exact normalized text. */
  countSwarmAuthors(textHash: string, excludingAuthorId: string): number {
    return this.count(
      `SELECT COUNT(DISTINCT author_id) AS n FROM seen_replies
       WHERE text_hash = ? AND author_id != ?`,
      textHash,
      excludingAuthorId,
    )
  }

  /** Rods for this author including a candidate watched id (for in-cycle cross-rod). */
  authorRodCountWith(
    authorId: string,
    watchedUserId: string,
    excludingTweetId: string,
  ): number {
    const rows = this.rows<{ id: string }>(
      `SELECT DISTINCT watched_user_id AS id FROM seen_replies
       WHERE author_id = ? AND tweet_id != ?`,
      authorId,
      excludingTweetId,
    )
    const set = new Set(rows.map((r) => r.id))
    set.add(watchedUserId)
    return set.size
  }

  saveMatchScore(
    matchId: number,
    score: number,
    decision: string,
    breakdown: Record<string, number>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO match_scores (match_id, score, decision, breakdown_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(match_id) DO UPDATE SET
           score = excluded.score,
           decision = excluded.decision,
           breakdown_json = excluded.breakdown_json`,
      )
      .run(matchId, score, decision, JSON.stringify(breakdown))
  }

  isNotSpam(userId: string): boolean {
    const row = this.row<{ expires_at: string }>(
      'SELECT expires_at FROM not_spam WHERE user_id = ?',
      userId,
    )
    if (!row) return false
    if (new Date(row.expires_at).getTime() <= this.clock.now().getTime()) {
      this.db.prepare('DELETE FROM not_spam WHERE user_id = ?').run(userId)
      return false
    }
    return true
  }

  markNotSpam(userId: string, cooldownDays: number, matchId: number | null): void {
    const now = this.clock.now()
    const expires = new Date(now.getTime() + cooldownDays * 86_400_000)
    this.db
      .prepare(
        `INSERT INTO not_spam (user_id, decided_at, expires_at, match_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           decided_at = excluded.decided_at,
           expires_at = excluded.expires_at,
           match_id = excluded.match_id`,
      )
      .run(userId, now.toISOString(), expires.toISOString(), matchId)
  }

  logReviewDecision(input: {
    matchId: number
    userId: string
    decision: 'approved' | 'rejected'
    intendedAction: Action
    keyword: string | null
    score: number | null
    breakdown: Record<string, number> | null
  }): void {
    this.db
      .prepare(
        `INSERT INTO review_decisions
           (match_id, user_id, decision, intended_action, keyword, score, score_breakdown, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.matchId,
        input.userId,
        input.decision,
        input.intendedAction,
        input.keyword,
        input.score,
        input.breakdown ? JSON.stringify(input.breakdown) : null,
        this.clock.now().toISOString(),
      )
  }

  getReviewQueue(): Array<{
    matchId: number
    spammerId: string
    spammerUsername: string
    keyword: string
    tweetId: string
    action: Action
    score: number | null
    breakdown: Record<string, number> | null
  }> {
    const rows = this.rows<{
      id: number
      spammer_id: string
      spammer_username: string
      keyword: string
      tweet_id: string
      action: Action
      score: number | null
      breakdown_json: string | null
    }>(
      `SELECT m.id, m.spammer_id, m.spammer_username, m.keyword, m.tweet_id, m.action,
              s.score, s.breakdown_json
       FROM block_queue q
       JOIN matches m ON m.id = q.match_id
       LEFT JOIN match_scores s ON s.match_id = m.id
       WHERE q.status = 'pending'
       ORDER BY m.id`,
    )
    return rows.map((row) => ({
      matchId: row.id,
      spammerId: row.spammer_id,
      spammerUsername: row.spammer_username,
      keyword: row.keyword,
      tweetId: row.tweet_id,
      action: row.action,
      score: row.score,
      breakdown: row.breakdown_json ? breakdownSchema.parse(JSON.parse(row.breakdown_json)) : null,
    }))
  }

}
