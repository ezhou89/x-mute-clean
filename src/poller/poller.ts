import type { Actor } from '../actor/actor.js'
import { shouldSkip } from '../actor/actor.js'
import type { Config, WatchedAccountRule } from '../config/schema.js'
import type { Limits } from '../limits/limits.js'
import { matchKeywords } from '../matcher/match.js'
import { buildQueries } from '../query-builder/build.js'
import { computeScore } from '../scoring/score.js'
import { replyLatencySeconds, snowflakeToDate } from '../scoring/snowflake.js'
import { textHash } from '../scoring/text-hash.js'
import type { Store } from '../store/store.js'
import { costOf } from '../x-client/cost.js'
import type { XClient } from '../x-client/types.js'

export interface CycleResult {
  matched: number
  acted: number
  postsRead: number
  skipped: number
  queued: number
  /** Logged but not actioned this cycle: dry-run, or the row was already resolved. */
  unapplied: number
}

export interface PollerOptions {
  live: boolean
  maxPagesPerCycle: number
}

function maxId(ids: string[]): string | null {
  let best: bigint | null = null
  for (const id of ids) {
    const value = BigInt(id)
    if (best === null || value > best) best = value
  }
  return best === null ? null : best.toString()
}

function minId(a: string, b: string): string {
  return BigInt(a) <= BigInt(b) ? a : b
}

export class Poller {
  private backoffStep = 0

  constructor(
    private readonly store: Store,
    private readonly client: XClient,
    private readonly actor: Actor,
    private readonly limits: Limits,
    private readonly config: Config,
    private readonly options: PollerOptions,
  ) {}

  /**
   * Drives matches left in `pending` by a crash between logMatch and the action.
   * Returns how many were actually driven, not how many were pending — in
   * dry-run nothing is driven and the same rows remain pending next start.
   */
  async reconcile(): Promise<number> {
    let driven = 0
    for (const match of this.store.getPendingMatches()) {
      const outcome = await this.actor.apply(match)
      if (outcome !== 'dry-run') driven += 1
    }
    return driven
  }

  /**
   * The oldest watermark among the group's members — but only when EVERY member
   * has one. If any account in the group is new, the whole group must scan from
   * the start of the window: a new account's backlog is older than an
   * established member's watermark, so filtering by that watermark would skip
   * it permanently. Re-reading is free inside X's 24h dedup window; missing is
   * not recoverable at all.
   */
  private groupSinceId(usernames: string[]): string | undefined {
    const ids = usernames.map((username) => this.store.getSinceId(username))
    if (ids.some((id) => id === null)) return undefined
    const present = ids as string[]
    return present.reduce((a, b) => (BigInt(a) <= BigInt(b) ? a : b))
  }

  async runOnce(): Promise<CycleResult> {
    this.limits.resetCycle()
    const result: CycleResult = {
      matched: 0,
      acted: 0,
      postsRead: 0,
      skipped: 0,
      queued: 0,
      unapplied: 0,
    }
    this.store.pruneSeenReplies(this.config.scoring.signalRetentionDays)

    const myUserId = await this.client.getMyUserId()
    const watchedIds = new Set<string>()
    const rulesByWatchedId = new Map<string, { keywords: string[]; exclude: string[]; sharp: string[]; action: 'mute' | 'block' }>()
    const resolvedRules: WatchedAccountRule[] = []
    const unresolved: string[] = []

    for (const rule of this.config.watched) {
      const userId = this.store.getWatchedUserId(rule.username)
      if (!userId) {
        unresolved.push(rule.username)
        continue
      }
      watchedIds.add(userId)
      rulesByWatchedId.set(userId, { keywords: rule.keywords, exclude: rule.exclude, sharp: rule.sharp, action: rule.action })
      resolvedRules.push(rule)
    }

    // Querying an unresolved account would burn paid reads on replies that are
    // then dropped, and would advance its watermark past a window we never
    // examined. Skip it loudly instead.
    if (unresolved.length > 0) {
      console.warn(
        `x-mute: not watching unresolved account(s): ${unresolved.map((u) => `@${u}`).join(', ')}`,
      )
    }

    // Watermark advances are deferred to the end of the cycle. Keyword chunking
    // can emit several groups covering the SAME usernames; if an early group
    // advanced the watermark, a later group's query would start after it and
    // permanently miss its own matches in that window.
    const advances = new Map<string, string>()
    const blocked = new Set<string>()

    for (const group of buildQueries(resolvedRules)) {
      this.limits.checkSpend()

      const search = await this.client.searchReplies(
        group.query,
        this.groupSinceId(group.usernames),
        this.options.maxPagesPerCycle,
      )
      result.postsRead += search.postsRead
      this.store.recordSpend(costOf('postRead', search.postsRead))

      if (search.truncated) {
        // Recent search returns newest-first, so the unfetched remainder is
        // OLDER. Advancing past it would skip those replies permanently, and
        // the 7-day window means they can never be recovered.
        for (const username of group.usernames) blocked.add(username)
        console.warn(
          `x-mute: ${group.usernames.map((u) => `@${u}`).join(', ')} produced more matches than ` +
            `maxPagesPerCycle (${this.options.maxPagesPerCycle}) can drain. Not advancing since_id — ` +
            `raise the page cap or narrow the keywords.`,
        )
      }

      for (const reply of search.replies) {
        if (!reply.inReplyToUserId) continue
        const rule = rulesByWatchedId.get(reply.inReplyToUserId)
        if (!rule) continue

        const keyword = matchKeywords(reply.text, rule.keywords, rule.exclude)
        if (!keyword) continue

        const skip = shouldSkip(this.store, reply.authorId, watchedIds, myUserId)
        if (skip) {
          result.skipped += 1
          continue
        }

        const hash = textHash(reply.text)
        const replyCreated =
          (reply.createdAt ? new Date(reply.createdAt) : null) ?? snowflakeToDate(reply.id)
        const parentCreated = reply.parentTweetId
          ? snowflakeToDate(reply.parentTweetId)
          : null
        const latency = replyLatencySeconds(replyCreated, parentCreated)

        const authorDup = this.store.hasAuthorDuplicate(reply.authorId, hash, reply.id)
        const swarmOthers = this.store.countSwarmAuthors(hash, reply.authorId)
        const rodCount = this.store.authorRodCountWith(
          reply.authorId,
          reply.inReplyToUserId,
          reply.id,
        )

        // Record after reading prior signals so the current tweet is not self-matched.
        this.store.recordSeenReply({
          tweetId: reply.id,
          authorId: reply.authorId,
          watchedUserId: reply.inReplyToUserId,
          textHash: hash,
          parentTweetId: reply.parentTweetId,
          replyCreatedAt: replyCreated?.toISOString() ?? null,
          parentCreatedAt: parentCreated?.toISOString() ?? null,
        })

        const scoring = this.config.scoring
        let queueForReview = rule.action === 'block'
        let ignore = false
        let scoreResult: ReturnType<typeof computeScore> | null = null

        if (scoring.enabled) {
          const phraseTier = rule.sharp.includes(keyword) ? 'sharp' : 'broad'
          scoreResult = computeScore(
            {
              phraseMatched: true,
              phraseTier,
              authorDuplicate: authorDup,
              swarmDuplicate: swarmOthers + 1 >= scoring.swarmMinAuthors,
              crossRod: rodCount >= 2,
              fastReply: latency !== null && latency <= scoring.fastReplySeconds,
            },
            scoring.weights,
            scoring.thresholds,
          )
          if (scoreResult.decision === 'ignore') ignore = true
          else if (scoreResult.decision === 'review') queueForReview = true
          // decision === 'mute' keeps queueForReview only if rule.action === 'block'
          if (scoreResult.decision === 'mute' && rule.action === 'mute') queueForReview = false

          const parts = Object.entries(scoreResult.breakdown)
            .map(([k, v]) => `${k}=${v}`)
            .join(' ')
          console.log(
            `score @${reply.authorUsername || reply.authorId} keyword="${keyword}"` +
              ` tier=${scoreResult.phraseTier ?? 'n/a'} ` +
              `total=${scoreResult.score} → ${scoreResult.decision}` +
              (parts ? ` [${parts}]` : '') +
              (latency !== null ? ` latency=${latency.toFixed(1)}s` : '') +
              ` rod=${reply.inReplyToUserId}`,
          )
        }

        if (ignore) {
          result.skipped += 1
          continue
        }

        result.matched += 1
        const matchId = this.store.logMatch({
          tweetId: reply.id,
          spammerId: reply.authorId,
          spammerUsername: reply.authorUsername,
          watchedUserId: reply.inReplyToUserId,
          keyword,
          action: rule.action,
        })
        if (scoreResult) {
          this.store.saveMatchScore(
            matchId,
            scoreResult.score,
            scoreResult.decision,
            scoreResult.breakdown,
          )
        }
        const record = this.store.getPendingMatches().find((m) => m.id === matchId)
        if (!record) {
          result.unapplied += 1
          continue
        }

        const outcome = queueForReview
          ? this.actor.queueForReview(record)
          : await this.actor.apply(record)
        if (outcome === 'muted') result.acted += 1
        else if (outcome === 'skipped') result.skipped += 1
        else if (outcome === 'queued') result.queued += 1
        else result.unapplied += 1
      }

      // Take the MINIMUM newest id across every group covering a username, not
      // the maximum. Groups sharing a username (from keyword chunking) are
      // searched sequentially with real wall-clock time between them: if chunk
      // A searches at t0 (newest 100) and chunk B at t1 (newest 150, a reply
      // that arrived in between), advancing to 150 would mean a reply matching
      // chunk A's keywords with an id between 100 and 150 is never examined by
      // anything, permanently. Re-reading is free inside X's 24h dedup window;
      // missing is unrecoverable, so the lower (more conservative) bound wins.
      // Residual: a covering chunk that returns zero replies this cycle
      // contributes no candidate id at all, so a window bounded only by
      // intra-cycle query skew (seconds, between the groups that DID return
      // replies) can still go unexamined for that empty chunk's keywords.
      const newest = maxId(search.replies.map((reply) => reply.id))
      if (newest !== null) {
        for (const username of group.usernames) {
          const current = advances.get(username)
          advances.set(username, current === undefined ? newest : minId(current, newest))
        }
      }
    }

    // Only now, after every group and every match in them has been processed:
    // a throw anywhere above exits before any watermark moves, so the replies
    // are re-read next cycle rather than skipped.
    for (const [username, id] of advances) {
      if (!blocked.has(username)) this.store.advanceSinceId(username, id)
    }

    return result
  }

  nextIntervalSeconds(result: CycleResult): number {
    const { min, max } = this.config.pollIntervalSeconds
    if (result.matched > 0 || result.acted > 0) {
      this.backoffStep = 0
      return min
    }
    this.backoffStep = Math.min(this.backoffStep + 1, 16)
    return Math.min(max, min * 2 ** this.backoffStep)
  }
}
