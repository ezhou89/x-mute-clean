import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { systemClock } from '../src/clock.js'
import { Store } from '../src/store/store.js'

const fakeClient = { mute: vi.fn(async () => {}), block: vi.fn(async () => {}) }

vi.mock('../src/x-client/client.js', () => ({ createClient: () => fakeClient }))
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: async () => 'y', close: () => {} }),
}))

const { review } = await import('../src/cli/review.js')

let dbPath: string

function queueItem(store: Store, spammerId: string, action: 'mute' | 'block'): void {
  const matchId = store.logMatch({
    tweetId: `t-${spammerId}`,
    spammerId,
    spammerUsername: `user${spammerId}`,
    watchedUserId: 'w',
    keyword: 'reset pls',
    action,
  })
  store.enqueueBlock(matchId)
}

beforeEach(() => {
  dbPath = join(mkdtempSync(join(tmpdir(), 'x-mute-review-')), 'state.db')
  vi.stubEnv('X_MUTE_DB', dbPath)
  vi.stubEnv('X_MUTE_RULES', join(tmpdir(), 'x-mute-missing-rules.yaml'))
  fakeClient.mute.mockClear()
  fakeClient.block.mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const store = new Store(dbPath, systemClock)
  store.saveTokens({
    accessToken: 'a',
    refreshToken: 'r',
    expiresAt: new Date(Date.now() + 3_600_000),
    scopes: ['mute.write', 'block.write'],
  })
  store.close()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('review', () => {
  it('never mutes or blocks someone the operator follows or had already muted', async () => {
    const store = new Store(dbPath, systemClock)
    queueItem(store, 'followed', 'mute')
    queueItem(store, 'protected', 'block')
    queueItem(store, 'stranger', 'mute')
    store.setFollowAllowlist(['followed'])
    store.setProtectedUsers(['protected'])
    store.close()

    await review()

    expect(fakeClient.mute.mock.calls).toEqual([['stranger']])
    expect(fakeClient.block).not.toHaveBeenCalled()
    const after = new Store(dbPath, systemClock)
    expect(after.getReviewQueue()).toEqual([])
    after.close()
  })
})
