import { randomUUID } from 'node:crypto'
import { Actor } from '../actor/actor.js'
import { loadConfig } from '../config/load.js'
import { BreakerTripped, Limits } from '../limits/limits.js'
import { Poller } from '../poller/poller.js'
import { costOf } from '../x-client/cost.js'
import { withAuthorizedStore } from './authorized.js'
import { configPath } from './paths.js'

const LEASE_TTL_SECONDS = 300
const MAX_PAGES_PER_CYCLE = 5
// A clean install (or a Railway restart) that follows thousands of accounts
// would otherwise pay costOf('listRead', following.length) on every startup —
// at $0.001/account and the default $5.00/day ceiling, ~2000 follows alone
// halts the poller before the first search. Refresh only once a day.
const FOLLOW_REFRESH_INTERVAL_MS = 86_400_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runPoller(options: { live: boolean; once: boolean }): Promise<void> {
  const config = loadConfig(configPath())

  await withAuthorizedStore(async ({ store, client, clock }) => {
    const holder = randomUUID()
    if (!store.acquireLease(holder, LEASE_TTL_SECONDS)) {
      throw new Error('Another x-mute poller holds the lease. Stop it before starting a second one.')
    }

    const limits = new Limits(store, clock, config.limits)

    // Resolve handles to ids and detect renames — `to:username` returns nothing
    // silently when a watched account is renamed. This must happen before the
    // Actor is built, because the Actor enforces the skip rails itself and needs
    // the operator's id and the watched-account ids to do it.
    const watchedUsernames = config.watched.map((rule) => rule.username)
    const resolved = await client.resolveUsernames(watchedUsernames)
    store.recordSpend(costOf('ownRead', watchedUsernames.length))
    for (const rule of config.watched) {
      const userId = resolved.get(rule.username.toLowerCase())
      if (!userId) {
        console.warn(`WARNING: @${rule.username} did not resolve. Renamed or suspended?`)
        continue
      }
      const known = store.getWatchedUserId(rule.username)
      if (known && known !== userId) {
        console.warn(`WARNING: @${rule.username} now resolves to a different account (${known} → ${userId}).`)
      }
      store.upsertWatchedAccount(rule.username, userId)
    }

    // Refresh the follow allowlist here too, not only at `setup` time. The
    // README claims x-mute never mutes someone you follow — that is only true
    // for follows that existed at setup unless this is kept current. But only
    // when stale: refreshing on every startup would charge
    // costOf('listRead', following.length) each time, and a large following
    // list can consume a meaningful chunk of the daily spend ceiling on a
    // simple process restart.
    const lastRefreshed = store.followAllowlistRefreshedAt()
    const isStale =
      lastRefreshed === null || clock.now().getTime() - lastRefreshed.getTime() >= FOLLOW_REFRESH_INTERVAL_MS
    if (isStale) {
      const followingIds = await client.getFollowingIds()
      store.setFollowAllowlist(followingIds)
      store.recordSpend(costOf('listRead', followingIds.length))
    } else {
      console.log(`Follow allowlist is fresh (last refreshed ${lastRefreshed.toISOString()}); skipping.`)
    }

    const myUserId = await client.getMyUserId()
    store.recordSpend(costOf('ownRead', 1))
    const watchedUserIds = new Set(
      config.watched
        .map((rule) => store.getWatchedUserId(rule.username))
        .filter((id): id is string => id !== null),
    )
    const actor = new Actor(store, client, limits, {
      live: options.live,
      myUserId,
      watchedUserIds,
    })
    const poller = new Poller(store, client, actor, limits, config, {
      live: options.live,
      maxPagesPerCycle: MAX_PAGES_PER_CYCLE,
    })

    console.log(options.live ? 'Running LIVE.' : 'Running in dry-run. Pass --live to act.')

    let reconciled = false

    for (;;) {
      try {
        if (!reconciled) {
          // Inside the try so a breaker tripped during startup recovery halts
          // gracefully instead of crashing the process.
          const recovered = await poller.reconcile()
          if (recovered > 0) {
            console.log(`Recovered ${recovered} pending match(es) from a previous run.`)
          }
          reconciled = true
        }
        const result = await poller.runOnce()
        console.log(
          `read ${result.postsRead} · matched ${result.matched} · acted ${result.acted} · ` +
            `skipped ${result.skipped} · queued ${result.queued} · unapplied ${result.unapplied}`,
        )
        if (options.once) break
        const interval = poller.nextIntervalSeconds(result)
        // Renew AFTER the sleep, not before: with maxPollIntervalSeconds able
        // to exceed the lease TTL, renewing beforehand lets the lease expire
        // mid-sleep. A second process would then legitimately acquire it,
        // and this one would wake up still believing it holds it — two live
        // pollers acting at once. The return value is not optional to check:
        // if another holder won the lease while this one slept, halt rather
        // than keep acting under a lease we no longer hold.
        await sleep(interval * 1000)
        if (!store.acquireLease(holder, LEASE_TTL_SECONDS)) {
          console.error('HALTED: another x-mute poller took the lease while this one slept.')
          break
        }
      } catch (error) {
        if (error instanceof BreakerTripped) {
          console.error(`HALTED: ${error.reason}`)
          break
        }
        throw error
      }
    }
  })
}
