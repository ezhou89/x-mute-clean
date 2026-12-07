import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fixedClock } from '../src/clock.js'
import { Actor, shouldSkip } from '../src/actor/actor.js'
import { BreakerTripped, Limits } from '../src/limits/limits.js'
import { Store } from '../src/store/store.js'
import type { XClient } from '../src/x-client/types.js'

const clock = fixedClock('2026-08-04T12:00:00.000Z')
const CONFIG = { maxActionsPerCycle: 10, maxActionsPerHour: 50, maxSpendUsdPerDay: 5 }

let store: Store
let client: XClient
let limits: Limits

beforeEach(() => {
  store = new Store(join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'), clock)
  limits = new Limits(store, clock, CONFIG)
  client = {
    searchReplies: vi.fn(),
    mute: vi.fn().mockResolvedValue(undefined),
    unmute: vi.fn().mockResolvedValue(undefined),
    block: vi.fn().mockResolvedValue(undefined),
    getMutedIds: vi.fn(),
    getFollowingIds: vi.fn(),
    resolveUsernames: vi.fn(),
    getMyUserId: vi.fn().mockResolvedValue('me'),
  }
})

function match(overrides: Partial<Parameters<Store['logMatch']>[0]> = {}) {
  const id = store.logMatch({
    tweetId: '900',
    spammerId: '42',
    spammerUsername: 'spammer',
    watchedUserId: '123',
    keyword: 'reset',
    action: 'mute',
    ...overrides,
  })
  return store.getPendingMatches().find((m) => m.id === id)!
}

function actorOptions(overrides: Partial<{ live: boolean }> = {}) {
  return { live: true, myUserId: 'me', watchedUserIds: new Set(['123']), ...overrides }
}

describe('shouldSkip', () => {
  it('skips the operator', () => {
    expect(shouldSkip(store, 'me', new Set(['123']), 'me')).toBe('self')
  })
  it('skips the watched account itself', () => {
    expect(shouldSkip(store, '123', new Set(['123']), 'me')).toBe('watched')
  })
  it('skips an already-actioned user', () => {
    store.logAction('42', 'mute')
    expect(shouldSkip(store, '42', new Set(['123']), 'me')).toBe('already-actioned')
  })
  it('skips a followed user', () => {
    store.setFollowAllowlist(['42'])
    expect(shouldSkip(store, '42', new Set(['123']), 'me')).toBe('followed')
  })
  it('skips a protected pre-existing mute', () => {
    store.setProtectedUsers(['42'])
    expect(shouldSkip(store, '42', new Set(['123']), 'me')).toBe('protected')
  })
  it('returns null for an ordinary spammer', () => {
    expect(shouldSkip(store, '42', new Set(['123']), 'me')).toBeNull()
  })
})

describe('Actor', () => {
  it('mutes and records the action in live mode', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(await actor.apply(match())).toBe('muted')
    expect(client.mute).toHaveBeenCalledWith('42')
    expect(store.hasActioned('42')).toBe(true)
    expect(store.getPendingMatches()).toHaveLength(0)
  })

  it('does not call the API in dry-run mode', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: false }))
    expect(await actor.apply(match())).toBe('dry-run')
    expect(client.mute).not.toHaveBeenCalled()
    expect(store.getPendingMatches()).toHaveLength(1)
  })

  it('queues a block rather than blocking directly', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(await actor.apply(match({ action: 'block' }))).toBe('queued')
    expect(client.block).not.toHaveBeenCalled()
  })

  it('records spend for each write', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    await actor.apply(match())
    expect(store.getSpendToday()).toBeCloseTo(0.015, 6)
  })

  it('propagates a tripped breaker without acting', async () => {
    store.recordSpend(10)
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    await expect(actor.apply(match())).rejects.toThrow(/spend/)
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('never mutes the same user twice', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    await actor.apply(match())
    expect(await actor.apply(match({ tweetId: '901' }))).toBe('skipped')
    expect(client.mute).toHaveBeenCalledTimes(1)
  })

  it('keeps the store-backed action log and in-memory cycle counter in lockstep', async () => {
    const cappedLimits = new Limits(store, clock, { ...CONFIG, maxActionsPerCycle: 1 })
    const actor = new Actor(store, client, cappedLimits, actorOptions({ live: true }))

    expect(await actor.apply(match())).toBe('muted')

    // Store side: the action was durably persisted.
    expect(store.hasActioned('42')).toBe(true)

    // Limits side: recordAction() moved in lockstep with markActioned(), so the
    // in-memory per-cycle cap (1) is now exhausted and the breaker trips on the
    // very next check, before any network call.
    expect(() => cappedLimits.checkAction()).toThrow(BreakerTripped)
  })

  it('skips the operator without calling the API', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(await actor.apply(match({ spammerId: 'me' }))).toBe('skipped')
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('skips a watched account without calling the API', async () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(await actor.apply(match({ spammerId: '123' }))).toBe('skipped')
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('skips a protected pre-existing mute and never marks it as an x-mute action', async () => {
    store.setProtectedUsers(['42'])
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(await actor.apply(match())).toBe('skipped')
    expect(client.mute).not.toHaveBeenCalled()
    expect(store.hasActioned('42')).toBe(false)
  })

  it('records billed spend when the mute call throws, then rethrows', async () => {
    const failing: XClient = {
      ...client,
      mute: vi.fn().mockRejectedValue(new Error('rate limited')),
    }
    const actor = new Actor(store, failing, limits, actorOptions({ live: true }))
    await expect(actor.apply(match())).rejects.toThrow('rate limited')
    expect(store.getSpendToday()).toBeCloseTo(0.015, 6)
  })
})

describe('Actor.queueForReview', () => {
  it('queues the match in live mode without calling the API', () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    const m = match()
    expect(actor.queueForReview(m)).toBe('queued')
    expect(store.getReviewQueue().map((item) => item.matchId)).toEqual([m.id])
    expect(store.getPendingMatches()).toEqual([])
    expect(client.mute).not.toHaveBeenCalled()
    expect(client.block).not.toHaveBeenCalled()
  })

  it('queues nothing in dry-run mode', () => {
    const actor = new Actor(store, client, limits, actorOptions({ live: false }))
    expect(actor.queueForReview(match())).toBe('dry-run')
    expect(store.getReviewQueue()).toEqual([])
    expect(store.getPendingMatches()).toHaveLength(1)
  })

  it('skips a followed user and marks the match skipped in live mode', () => {
    store.setFollowAllowlist(['42'])
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(actor.queueForReview(match())).toBe('skipped')
    expect(store.getReviewQueue()).toEqual([])
    expect(store.getPendingMatches()).toEqual([])
  })

  it('skips without touching the match in dry-run mode', () => {
    store.setFollowAllowlist(['42'])
    const actor = new Actor(store, client, limits, actorOptions({ live: false }))
    expect(actor.queueForReview(match())).toBe('skipped')
    expect(store.getPendingMatches()).toHaveLength(1)
  })

  it('propagates a tripped spend breaker before queueing', () => {
    store.recordSpend(10)
    const actor = new Actor(store, client, limits, actorOptions({ live: true }))
    expect(() => actor.queueForReview(match())).toThrow(BreakerTripped)
    expect(store.getReviewQueue()).toEqual([])
  })
})

describe('Actor.apply skip in dry-run', () => {
  it('leaves a skipped match pending in dry-run mode', async () => {
    store.setFollowAllowlist(['42'])
    const actor = new Actor(store, client, limits, actorOptions({ live: false }))
    expect(await actor.apply(match())).toBe('skipped')
    expect(store.getPendingMatches()).toHaveLength(1)
  })
})
