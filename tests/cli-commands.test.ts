import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { systemClock } from '../src/clock.js'
import { Store } from '../src/store/store.js'

// Characterization tests for the CLI commands that spend money or touch real
// accounts. They drive the real command functions against a real SQLite file
// with the X client and the terminal mocked out.

const fakeClient = {
  mute: vi.fn<(userId: string) => Promise<void>>(async () => {}),
  unmute: vi.fn<(me: string, userId: string) => Promise<void>>(async () => {}),
  block: vi.fn<(userId: string) => Promise<void>>(async () => {}),
  getMyUserId: vi.fn(async () => 'me'),
}
const answers: string[] = []

vi.mock('../src/x-client/client.js', () => ({ createClient: () => fakeClient }))
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({ question: async () => answers.shift() ?? '', close: () => {} }),
}))

const { undo } = await import('../src/cli/undo.js')
const { review } = await import('../src/cli/review.js')
const { runPoller } = await import('../src/cli/run.js')

let dbPath: string

function openStore(): Store {
  return new Store(dbPath, systemClock)
}

function authorize(): void {
  const store = openStore()
  store.saveTokens({
    accessToken: 'a',
    refreshToken: 'r',
    expiresAt: new Date(Date.now() + 3_600_000),
    scopes: ['mute.write', 'block.write'],
  })
  store.close()
}

function queue(store: Store, spammerId: string, action: 'mute' | 'block'): number {
  const matchId = store.logMatch({
    tweetId: `t-${spammerId}`,
    spammerId,
    spammerUsername: `user${spammerId}`,
    watchedUserId: 'w',
    keyword: 'reset pls',
    action,
  })
  store.enqueueBlock(matchId)
  return matchId
}

beforeEach(() => {
  dbPath = join(mkdtempSync(join(tmpdir(), 'x-mute-cli-')), 'state.db')
  vi.stubEnv('X_MUTE_DB', dbPath)
  vi.stubEnv('X_MUTE_RULES', join(tmpdir(), 'x-mute-missing-rules.yaml'))
  for (const fn of Object.values(fakeClient)) fn.mockClear()
  fakeClient.unmute.mockImplementation(async () => {})
  answers.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('commands refuse to run before setup', () => {
  it('undo', async () => {
    await expect(undo(10)).rejects.toThrow('Not authorized. Run `x-mute setup` first.')
  })

  it('review', async () => {
    await expect(review()).rejects.toThrow('Not authorized. Run `x-mute setup` first.')
  })

  it('run', async () => {
    vi.stubEnv('X_MUTE_RULES', 'rules.example.yaml')
    await expect(runPoller({ live: false, once: true })).rejects.toThrow(
      'Not authorized. Run `x-mute setup` first.',
    )
  })
})

describe('undo', () => {
  it('unmutes x-mute mutes, charges users/me once plus one write each, and marks them undone', async () => {
    authorize()
    const store = openStore()
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    store.close()

    await undo(10)

    expect(fakeClient.unmute.mock.calls.map((call) => call[1]).sort()).toEqual(['1', '2'])
    expect(fakeClient.unmute.mock.calls.every((call) => call[0] === 'me')).toBe(true)
    const after = openStore()
    expect(after.getSpendToday()).toBeCloseTo(0.001 + 2 * 0.015, 6)
    expect(after.listUndoableActions(10)).toEqual([])
    after.close()
  })

  it('leaves the failed user and the rest undoable when an unmute throws', async () => {
    authorize()
    const store = openStore()
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    store.close()
    fakeClient.unmute.mockImplementationOnce(async () => {
      throw new Error('network blip')
    })

    await expect(undo(10)).rejects.toThrow('network blip')
    const after = openStore()
    expect(after.listUndoableActions(10)).toHaveLength(2)
    after.close()
  })
})

describe('review', () => {
  it('approving a mute mutes, charges one write, and records the action', async () => {
    authorize()
    const store = openStore()
    queue(store, '42', 'mute')
    store.close()
    answers.push('y')

    await review()

    expect(fakeClient.mute.mock.calls).toEqual([['42']])
    const after = openStore()
    expect(after.getSpendToday()).toBeCloseTo(0.015, 6)
    expect(after.hasActioned('42')).toBe(true)
    expect(after.getReviewQueue()).toEqual([])
    after.close()
  })

  it('approving a block blocks and charges one write', async () => {
    authorize()
    const store = openStore()
    queue(store, '43', 'block')
    store.close()
    answers.push('y')

    await review()

    expect(fakeClient.block.mock.calls).toEqual([['43']])
    expect(fakeClient.mute).not.toHaveBeenCalled()
    const after = openStore()
    expect(after.getSpendToday()).toBeCloseTo(0.015, 6)
    after.close()
  })

  it('rejecting calls no API, charges nothing, and marks the user not-spam', async () => {
    authorize()
    const store = openStore()
    queue(store, '44', 'mute')
    store.close()
    answers.push('n')

    await review()

    expect(fakeClient.mute).not.toHaveBeenCalled()
    const after = openStore()
    expect(after.getSpendToday()).toBe(0)
    expect(after.isNotSpam('44')).toBe(true)
    expect(after.getReviewQueue()).toEqual([])
    after.close()
  })

  it('leaves the item queued when the write fails', async () => {
    authorize()
    const store = openStore()
    queue(store, '45', 'mute')
    store.close()
    answers.push('y')
    fakeClient.mute.mockImplementationOnce(async () => {
      throw new Error('rate limited')
    })

    await expect(review()).rejects.toThrow('rate limited')
    const after = openStore()
    expect(after.getReviewQueue()).toHaveLength(1)
    after.close()
  })
})
