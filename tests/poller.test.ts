import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Actor } from '../src/actor/actor.js'
import { fixedClock } from '../src/clock.js'
import type { Config } from '../src/config/schema.js'
import { Limits } from '../src/limits/limits.js'
import { Poller } from '../src/poller/poller.js'
import { Store } from '../src/store/store.js'
import type { ReplyResult, XClient } from '../src/x-client/types.js'

const clock = fixedClock('2026-08-04T12:00:00.000Z')
const CONFIG: Config = {
  watched: [{ username: 'exampleaccount', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' as const }],
  pollIntervalSeconds: { min: 120, max: 3600 },
  limits: { maxActionsPerCycle: 10, maxActionsPerHour: 50, maxSpendUsdPerDay: 5 },
  scoring: {
    enabled: false,
    weights: {
      phraseMatch: 1,
      phraseMatchSharp: 3,
      authorDuplicate: 2,
      swarmDuplicate: 2,
      crossRod: 2,
      fastReply: 1,
    },
    thresholds: { mute: 3, review: 1 },
    fastReplySeconds: 30,
    swarmMinAuthors: 3,
    signalRetentionDays: 14,
    notSpamCooldownDays: 30,
  },
}


let store: Store
let client: XClient

function reply(overrides: Partial<ReplyResult> = {}): ReplyResult {
  return {
    id: '900',
    text: 'reset',
    authorId: '42',
    authorUsername: 'spammer',
    inReplyToUserId: '123',
    createdAt: null,
    parentTweetId: null,
    ...overrides,
  }
}

function makePoller(replies: ReplyResult[], live = true, config: Config = CONFIG) {
  client = {
    searchReplies: vi.fn().mockResolvedValue({ replies, postsRead: replies.length, truncated: false }),
    mute: vi.fn().mockResolvedValue(undefined),
    unmute: vi.fn().mockResolvedValue(undefined),
    block: vi.fn().mockResolvedValue(undefined),
    getMutedIds: vi.fn().mockResolvedValue([]),
    getFollowingIds: vi.fn().mockResolvedValue([]),
    resolveUsernames: vi.fn().mockResolvedValue(new Map([['exampleaccount', '123']])),
    getMyUserId: vi.fn().mockResolvedValue('me'),
  }
  const limits = new Limits(store, clock, config.limits)
  const actor = new Actor(store, client, limits, {
    live,
    myUserId: 'me',
    watchedUserIds: new Set(['123']),
  })
  return new Poller(store, client, actor, limits, config, { live, maxPagesPerCycle: 2 })
}

beforeEach(() => {
  store = new Store(join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'), clock)
  store.upsertWatchedAccount('exampleaccount', '123')
})

describe('runOnce', () => {
  it('matches a reply and mutes its author', async () => {
    const result = await makePoller([reply()]).runOnce()
    expect(result.matched).toBe(1)
    expect(result.acted).toBe(1)
    expect(client.mute).toHaveBeenCalledWith('42')
  })

  it('ignores a reply with no keyword', async () => {
    const result = await makePoller([reply({ text: 'nice post' })]).runOnce()
    expect(result.matched).toBe(0)
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('does not match a url containing the keyword', async () => {
    const result = await makePoller([reply({ text: 'see example.com/reset-password' })]).runOnce()
    expect(result.matched).toBe(0)
  })

  it('skips a followed account', async () => {
    store.setFollowAllowlist(['42'])
    const result = await makePoller([reply()]).runOnce()
    expect(result.skipped).toBe(1)
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('records spend for posts read', async () => {
    // getMyUserId() is memoized and charged once at startup (src/cli/run.ts),
    // not per cycle here, so no ownRead addend.
    await makePoller([reply()]).runOnce()
    expect(store.getSpendToday()).toBeCloseTo(0.005 + 0.015, 6)
  })

  it('advances since_id to the max returned id, compared as BigInt', async () => {
    await makePoller([reply({ id: '9' }), reply({ id: '10', authorId: '43' })]).runOnce()
    expect(store.getSinceId('exampleaccount')).toBe('10')
  })

  it('does not advance since_id when nothing is returned', async () => {
    store.advanceSinceId('exampleaccount', '500')
    await makePoller([]).runOnce()
    expect(store.getSinceId('exampleaccount')).toBe('500')
  })

  it('logs the match but takes no action in dry-run, and counts it as unapplied', async () => {
    const result = await makePoller([reply()], false).runOnce()
    expect(result.matched).toBe(1)
    expect(result.acted).toBe(0)
    expect(result.unapplied).toBe(1)
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('rejects on a mid-batch action failure and leaves since_id and the unprocessed match untouched', async () => {
    const replies = [
      reply({ id: '901', authorId: '1' }),
      reply({ id: '902', authorId: '2' }),
      reply({ id: '903', authorId: '3' }),
    ]
    const poller = makePoller(replies)
    vi.mocked(client.mute).mockImplementation(async (userId: string) => {
      if (userId === '2') throw new Error('mute failed')
    })

    await expect(poller.runOnce()).rejects.toThrow('mute failed')

    // since_id must not have moved at all: the batch never finished.
    expect(store.getSinceId('exampleaccount')).toBeNull()

    // The reply whose action failed (and the one after it, never reached)
    // must still be recoverable — the durable record survives the crash.
    const pending = store.getPendingMatches()
    expect(pending.map((m) => m.tweetId)).toContain('902')
  })

  it('does not advance since_id when the search was truncated', async () => {
    const poller = makePoller([])
    vi.mocked(client.searchReplies).mockResolvedValue({
      replies: [reply({ id: '999' })],
      postsRead: 1,
      truncated: true,
    })

    await poller.runOnce()

    expect(store.getSinceId('exampleaccount')).toBeNull()
  })

  it('does not query an unresolved account, and does not burn its window', async () => {
    const config: Config = {
      ...CONFIG,
      watched: [...CONFIG.watched, { username: 'ghost', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' }],
    }
    // Deliberately no store.upsertWatchedAccount('ghost', ...): it stays unresolved.
    const poller = makePoller([], true, config)

    await poller.runOnce()

    const queries = vi.mocked(client.searchReplies).mock.calls.map(([query]) => query)
    expect(queries.every((query) => !query.includes('ghost'))).toBe(true)
  })

  it('scans from the start when any account in a shared-keyword group has no watermark yet', async () => {
    const config: Config = {
      ...CONFIG,
      watched: [
        { username: 'exampleaccount', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' },
        { username: 'newacct', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' },
      ],
    }
    store.upsertWatchedAccount('newacct', '456')
    store.advanceSinceId('exampleaccount', '500')
    // newacct deliberately has no since_id: it is brand new.

    const poller = makePoller([], true, config)
    await poller.runOnce()

    const call = vi.mocked(client.searchReplies).mock.calls[0]
    expect(call?.[1]).toBeUndefined()
  })

  it('does not let an earlier keyword chunk hide matches found by a later chunk on the same account', async () => {
    const padKeywords = Array.from({ length: 100 }, (_, i) => `padkeyword${i}`)
    const config: Config = {
      ...CONFIG,
      watched: [{ username: 'exampleaccount', keywords: [...padKeywords, 'reset'], exclude: [], sharp: [], action: 'mute' }],
    }
    const poller = makePoller([], true, config)

    let call = 0
    vi.mocked(client.searchReplies).mockImplementation(async () => {
      call += 1
      // The first several chunk-groups cover this same account and return
      // unrelated (non-matching) replies with a high id, which would advance
      // the watermark if applied mid-cycle.
      if (call < 4) {
        return {
          replies: [reply({ id: '2000', text: 'unrelated', authorId: '99' })],
          postsRead: 1,
          truncated: false,
        }
      }
      // The last chunk-group (containing "reset") returns the real match,
      // with an OLDER id, on the same account.
      return {
        replies: [reply({ id: '900', authorId: '42' })],
        postsRead: 1,
        truncated: false,
      }
    })

    const result = await poller.runOnce()

    expect(result.matched).toBe(1)
    expect(client.mute).toHaveBeenCalledWith('42')

    // The critical mechanism: the fourth call must not have received the
    // watermark the earlier calls (on the same account) would have advanced
    // to, because advances are deferred until the whole cycle completes.
    const fourthCallSinceId = vi.mocked(client.searchReplies).mock.calls[3]?.[1]
    expect(fourthCallSinceId).toBeUndefined()

    // Final watermark is the MINIMUM across the whole cycle, not the max:
    // taking the max would strand the window between 900 and 2000 unexamined
    // by the "reset" chunk forever.
    expect(store.getSinceId('exampleaccount')).toBe('900')
  })

  it('advances a username to the MINIMUM newest id across groups covering it, not the maximum', async () => {
    // Force keyword chunking to split this single account's keywords across
    // two search queries (two groups both covering @exampleaccount). The first
    // group is searched at t0 and sees up to id 100; a reply arrives, then
    // the second group is searched at t1 and sees up to id 150. Advancing to
    // 150 would permanently skip anything between 100 and 150 that only the
    // first group's keywords would have matched.
    const padKeywords = Array.from({ length: 100 }, (_, i) => `padkeyword${i}`)
    const config: Config = {
      ...CONFIG,
      watched: [{ username: 'exampleaccount', keywords: [...padKeywords, 'reset'], exclude: [], sharp: [], action: 'mute' }],
    }
    const poller = makePoller([], true, config)

    let call = 0
    vi.mocked(client.searchReplies).mockImplementation(async () => {
      call += 1
      if (call === 1) {
        return {
          replies: [reply({ id: '100', text: 'unrelated', authorId: '11' })],
          postsRead: 1,
          truncated: false,
        }
      }
      return {
        replies: [reply({ id: '150', text: 'unrelated', authorId: '12' })],
        postsRead: 1,
        truncated: false,
      }
    })

    await poller.runOnce()

    expect(store.getSinceId('exampleaccount')).toBe('100')
  })
})

describe('reconcile', () => {
  it('drives a pending match left behind by a crash exactly once', async () => {
    store.logMatch({
      tweetId: '900',
      spammerId: '42',
      spammerUsername: 'spammer',
      watchedUserId: '123',
      keyword: 'reset',
      action: 'mute',
    })
    const poller = makePoller([])
    expect(await poller.reconcile()).toBe(1)
    expect(client.mute).toHaveBeenCalledTimes(1)
    expect(await poller.reconcile()).toBe(0)
  })

  it('does not advance since_id past an unprocessed match', async () => {
    store.advanceSinceId('exampleaccount', '100')
    store.logMatch({
      tweetId: '900',
      spammerId: '42',
      spammerUsername: 'spammer',
      watchedUserId: '123',
      keyword: 'reset',
      action: 'mute',
    })
    await makePoller([]).reconcile()
    expect(store.getSinceId('exampleaccount')).toBe('100')
  })

  it('returns 0 driven in dry-run, since nothing was actually actioned', async () => {
    store.logMatch({
      tweetId: '900',
      spammerId: '42',
      spammerUsername: 'spammer',
      watchedUserId: '123',
      keyword: 'reset',
      action: 'mute',
    })
    const poller = makePoller([], false)
    expect(await poller.reconcile()).toBe(0)
    expect(client.mute).not.toHaveBeenCalled()
  })
})

describe('nextIntervalSeconds', () => {
  it('polls at the minimum interval when matches are found', () => {
    const poller = makePoller([])
    expect(
      poller.nextIntervalSeconds({ matched: 3, acted: 3, postsRead: 3, skipped: 0, queued: 0, unapplied: 0 }),
    ).toBe(120)
  })

  it('backs off toward the maximum when nothing is found', () => {
    const poller = makePoller([])
    const first = poller.nextIntervalSeconds({
      matched: 0,
      acted: 0,
      postsRead: 0,
      skipped: 0,
      queued: 0,
      unapplied: 0,
    })
    const second = poller.nextIntervalSeconds({
      matched: 0,
      acted: 0,
      postsRead: 0,
      skipped: 0,
      queued: 0,
      unapplied: 0,
    })
    expect(second).toBeGreaterThan(first)
    expect(second).toBeLessThanOrEqual(3600)
  })
})
