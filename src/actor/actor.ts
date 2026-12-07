import type { Limits } from '../limits/limits.js'
import type { MatchRecord, Store } from '../store/store.js'
import { costOf } from '../x-client/cost.js'
import type { XClient } from '../x-client/types.js'

export type SkipReason =
  | 'self'
  | 'watched'
  | 'protected'
  | 'followed'
  | 'already-actioned'
  | 'not-spam'

export type ActionOutcome = 'muted' | 'queued' | 'skipped' | 'dry-run'

export function shouldSkip(
  store: Store,
  spammerId: string,
  watchedUserIds: Set<string>,
  myUserId: string,
): SkipReason | null {
  if (spammerId === myUserId) return 'self'
  if (watchedUserIds.has(spammerId)) return 'watched'
  // Protected is checked BEFORE already-actioned: a mute the operator made by
  // hand must never be labelled an x-mute action, or `undo` could reverse it.
  if (store.isProtected(spammerId)) return 'protected'
  if (store.isFollowed(spammerId)) return 'followed'
  if (store.hasActioned(spammerId)) return 'already-actioned'
  if (store.isNotSpam(spammerId)) return 'not-spam'
  return null
}

export interface ActorOptions {
  live: boolean
  myUserId: string
  watchedUserIds: Set<string>
}

export class Actor {
  constructor(
    private readonly store: Store,
    private readonly client: XClient,
    private readonly limits: Limits,
    private readonly options: ActorOptions,
  ) {}

  /**
   * Breakers first (they throw), then the skip rails. Returns true when the
   * match must be skipped, marking it skipped in live mode. Defence in depth:
   * the poller filters too, but this is the only module that touches a real
   * account, so a poller bug must not be able to mute the operator or someone
   * they follow.
   */
  private checkRails(match: MatchRecord): boolean {
    this.limits.checkSpend()
    this.limits.checkAction()
    const skip = shouldSkip(
      this.store,
      match.spammerId,
      this.options.watchedUserIds,
      this.options.myUserId,
    )
    if (skip === null) return false
    if (this.options.live) this.store.markSkipped(match.id)
    return true
  }

  async apply(match: MatchRecord): Promise<ActionOutcome> {
    if (this.checkRails(match)) return 'skipped'
    if (!this.options.live) return 'dry-run'

    if (match.action === 'block') {
      this.store.enqueueBlock(match.id)
      this.store.markSkipped(match.id)
      return 'queued'
    }

    try {
      await this.client.mute(match.spammerId)
    } catch (error) {
      // The request was billed even though it failed.
      this.store.recordSpend(costOf('interactionWrite', 1))
      throw error
    }

    // markActioned is transactional and includes logAction, so the durable
    // "do not re-mute this person" record lands before anything in memory.
    // A crash between the mute and this line costs at most one duplicate mute
    // attempt on the next cycle, which X treats as idempotent.
    this.store.markActioned(match.id, match.spammerId, 'mute')
    this.limits.recordAction()
    this.store.recordSpend(costOf('interactionWrite', 1))
    return 'muted'
  }

  /** Queue a match for human review (gray-zone mute or explicit block). */
  queueForReview(match: MatchRecord): ActionOutcome {
    if (this.checkRails(match)) return 'skipped'
    if (!this.options.live) return 'dry-run'
    this.store.enqueueBlock(match.id)
    this.store.markSkipped(match.id)
    return 'queued'
  }
}
