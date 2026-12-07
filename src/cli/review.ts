import { createInterface } from 'node:readline/promises'
import { loadConfig } from '../config/load.js'
import { DEFAULT_NOT_SPAM_COOLDOWN_DAYS } from '../scoring/defaults.js'
import { costOf } from '../x-client/cost.js'
import { withAuthorizedStore } from './authorized.js'
import { configPath } from './paths.js'

/**
 * Interactive review of the gray-zone / block queue.
 * Approve → perform the match's intended action (mute or block).
 * Reject → remember as not-spam for scoring.notSpamCooldownDays.
 */
export async function review(): Promise<void> {
  await withAuthorizedStore(async ({ store, client }) => {
    let cooldownDays = DEFAULT_NOT_SPAM_COOLDOWN_DAYS
    try {
      cooldownDays = loadConfig(configPath()).scoring.notSpamCooldownDays
    } catch {
      // Review can still run with defaults if rules.yaml is missing.
    }

    const rl = createInterface({ input: process.stdin, output: process.stdout })

    try {
      const queue = store.getReviewQueue()
      if (queue.length === 0) {
        console.log('Review queue is empty.')
        return
      }

      for (const item of queue) {
        // Same rail as the poller: never mute or block someone the operator
        // follows or had muted before x-mute ran, even if they were queued
        // before the follow or the allowlist refresh.
        if (store.isProtected(item.spammerId) || store.isFollowed(item.spammerId)) {
          store.decideBlock(item.matchId, false)
          console.log(`\nskipped @${item.spammerUsername}: you follow them or muted them before x-mute ran`)
          continue
        }

        const breakdown = item.breakdown
          ? Object.entries(item.breakdown)
              .map(([k, v]) => `${k}=${v}`)
              .join(' ')
          : ''
        console.log(
          `\n@${item.spammerUsername} matched "${item.keyword}"` +
            ` (intended ${item.action})` +
            (item.score !== null ? ` score=${item.score}` : '') +
            (breakdown ? ` [${breakdown}]` : '') +
            `\n  https://x.com/i/web/status/${item.tweetId}`,
        )
        const answer = await rl.question('approve? [y/N] ')
        const approved = answer.trim().toLowerCase() === 'y'

        if (!approved) {
          store.decideBlock(item.matchId, false)
          store.markNotSpam(item.spammerId, cooldownDays, item.matchId)
          store.logReviewDecision({
            matchId: item.matchId,
            userId: item.spammerId,
            decision: 'rejected',
            intendedAction: item.action,
            keyword: item.keyword,
            score: item.score,
            breakdown: item.breakdown,
          })
          console.log(`rejected — not-spam for ${cooldownDays} days`)
          continue
        }

        // Act first, decide after: a failed write must leave the row pending.
        if (item.action === 'block') await client.block(item.spammerId)
        else await client.mute(item.spammerId)
        store.decideBlock(item.matchId, true)
        store.logAction(item.spammerId, item.action)
        store.recordSpend(costOf('interactionWrite', 1))
        console.log(item.action === 'block' ? 'blocked' : 'muted')
        store.logReviewDecision({
          matchId: item.matchId,
          userId: item.spammerId,
          decision: 'approved',
          intendedAction: item.action,
          keyword: item.keyword,
          score: item.score,
          breakdown: item.breakdown,
        })
      }
    } finally {
      rl.close()
    }
  })
}
