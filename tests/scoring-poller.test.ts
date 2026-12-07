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
import { textHash } from '../src/scoring/text-hash.js'

const clock = fixedClock('2026-10-08T12:00:00.000Z')

const SCORING_ON: Config['scoring'] = {
  enabled: true,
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
}

const CONFIG: Config = {
  watched: [
    { username: 'rodone', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' },
    { username: 'rodtwo', keywords: ['reset'], exclude: [], sharp: [], action: 'mute' },
  ],
  pollIntervalSeconds: { min: 120, max: 3600 },
  limits: { maxActionsPerCycle: 10, maxActionsPerHour: 50, maxSpendUsdPerDay: 5 },
  scoring: SCORING_ON,
}

let store: Store
let client: XClient

function reply(overrides: Partial<ReplyResult> = {}): ReplyResult {
  return {
    id: '1000',
    text: 'reset pls',
    authorId: '42',
    authorUsername: 'spammer',
    inReplyToUserId: '1',
    createdAt: '2026-10-08T12:00:10.000Z',
    parentTweetId: null,
    ...overrides,
  }
}

function makePoller(replies: ReplyResult[], live = true) {
  client = {
    searchReplies: vi.fn().mockResolvedValue({ replies, postsRead: replies.length, truncated: false }),
    mute: vi.fn().mockResolvedValue(undefined),
    unmute: vi.fn().mockResolvedValue(undefined),
    block: vi.fn().mockResolvedValue(undefined),
    getMutedIds: vi.fn().mockResolvedValue([]),
    getFollowingIds: vi.fn().mockResolvedValue([]),
    resolveUsernames: vi.fn().mockResolvedValue(
      new Map([
        ['rodone', '1'],
        ['rodtwo', '2'],
      ]),
    ),
    getMyUserId: vi.fn().mockResolvedValue('me'),
  }
  const limits = new Limits(store, clock, CONFIG.limits)
  const actor = new Actor(store, client, limits, {
    live,
    myUserId: 'me',
    watchedUserIds: new Set(['1', '2']),
  })
  return new Poller(store, client, actor, limits, CONFIG, { live, maxPagesPerCycle: 2 })
}

beforeEach(() => {
  store = new Store(join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'), clock)
  store.upsertWatchedAccount('rodone', '1')
  store.upsertWatchedAccount('rodtwo', '2')
})

describe('scoring poller', () => {
  it('queues broad phrase-only matches for review when scoring is on', async () => {
    const result = await makePoller([reply({ text: 'reset' })]).runOnce()
    expect(result.queued).toBe(1)
    expect(result.acted).toBe(0)
    expect(client.mute).not.toHaveBeenCalled()
    expect(store.getReviewQueue()).toHaveLength(1)
  })

  it('auto-mutes a sharp phrase without other signals', async () => {
    const sharpConfig: Config = {
      ...CONFIG,
      watched: [
        {
          username: 'rodone',
          keywords: ['reset pls'],
          exclude: [],
          sharp: ['reset pls'],
          action: 'mute',
        },
      ],
    }
    client = {
      searchReplies: vi.fn().mockResolvedValue({
        replies: [reply({ text: 'reset pls', inReplyToUserId: '1' })],
        postsRead: 1,
        truncated: false,
      }),
      mute: vi.fn().mockResolvedValue(undefined),
      unmute: vi.fn().mockResolvedValue(undefined),
      block: vi.fn().mockResolvedValue(undefined),
      getMutedIds: vi.fn().mockResolvedValue([]),
      getFollowingIds: vi.fn().mockResolvedValue([]),
      resolveUsernames: vi.fn().mockResolvedValue(new Map([['rodone', '1']])),
      getMyUserId: vi.fn().mockResolvedValue('me'),
    }
    const limits = new Limits(store, clock, sharpConfig.limits)
    const actor = new Actor(store, client, limits, {
      live: true,
      myUserId: 'me',
      watchedUserIds: new Set(['1']),
    })
    const poller = new Poller(store, client, actor, limits, sharpConfig, {
      live: true,
      maxPagesPerCycle: 2,
    })
    const result = await poller.runOnce()
    expect(result.acted).toBe(1)
    expect(client.mute).toHaveBeenCalledWith('42')
  })

  it('auto-mutes when phrase + author duplicate reach mute threshold', async () => {
    store.recordSeenReply({
      tweetId: '999',
      authorId: '42',
      watchedUserId: '1',
      textHash: textHash('reset'),
      parentTweetId: null,
      replyCreatedAt: null,
      parentCreatedAt: null,
    })
    const result = await makePoller([reply({ id: '1001', text: 'reset' })]).runOnce()
    expect(result.acted).toBe(1)
    expect(client.mute).toHaveBeenCalledWith('42')
  })

  it('auto-mutes on cross-rod presence', async () => {
    store.recordSeenReply({
      tweetId: '500',
      authorId: '42',
      watchedUserId: '2',
      textHash: 'unrelated',
      parentTweetId: null,
      replyCreatedAt: null,
      parentCreatedAt: null,
    })
    const result = await makePoller([reply({ text: 'reset', inReplyToUserId: '1' })]).runOnce()
    expect(result.acted).toBe(1)
    expect(client.mute).toHaveBeenCalled()
  })

  it('skips accounts marked not-spam', async () => {
    store.markNotSpam('42', 30, null)
    const result = await makePoller([reply({ text: 'reset' })]).runOnce()
    expect(result.skipped).toBe(1)
    expect(result.matched).toBe(0)
  })

  it('dry-run still reports score path without muting', async () => {
    const result = await makePoller([reply({ text: 'reset' })], false).runOnce()
    expect(result.matched).toBe(1)
    expect(result.unapplied).toBe(1)
    expect(client.mute).not.toHaveBeenCalled()
  })

  it('packs multiple rods into one search when keyword sets match', async () => {
    await makePoller([]).runOnce()
    expect(client.searchReplies).toHaveBeenCalled()
    const query = (client.searchReplies as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(query).toContain('to:rodone')
    expect(query).toContain('to:rodtwo')
  })
})
