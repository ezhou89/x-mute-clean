import { existsSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import { fixedClock } from '../src/clock.js'
import { Store } from '../src/store/store.js'

const clock = fixedClock('2026-08-04T12:00:00.000Z')
let store: Store
let dbPath: string

beforeEach(() => {
  dbPath = join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db')
  store = new Store(dbPath, clock)
})

describe('tokens', () => {
  it('round-trips tokens', () => {
    store.saveTokens({
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: new Date('2026-08-04T14:00:00.000Z'),
      scopes: ['tweet.read', 'mute.write'],
    })
    const tokens = store.getTokens()
    expect(tokens?.refreshToken).toBe('r')
    expect(tokens?.scopes).toEqual(['tweet.read', 'mute.write'])
  })

  it('returns null before setup', () => {
    expect(store.getTokens()).toBeNull()
  })
})

describe('watched accounts and since_id', () => {
  it('stores resolved ids and advances since_id', () => {
    store.upsertWatchedAccount('exampleaccount', '123')
    expect(store.getSinceId('exampleaccount')).toBeNull()
    store.advanceSinceId('exampleaccount', '1000')
    expect(store.getSinceId('exampleaccount')).toBe('1000')
  })

  it('never moves since_id backwards', () => {
    store.upsertWatchedAccount('exampleaccount', '123')
    store.advanceSinceId('exampleaccount', '1000')
    store.advanceSinceId('exampleaccount', '999')
    expect(store.getSinceId('exampleaccount')).toBe('1000')
  })

  it('compares since_id as BigInt, not lexically', () => {
    store.upsertWatchedAccount('exampleaccount', '123')
    store.advanceSinceId('exampleaccount', '9')
    store.advanceSinceId('exampleaccount', '10')
    expect(store.getSinceId('exampleaccount')).toBe('10')
  })

  it('detects a renamed handle by comparing resolved ids', () => {
    store.upsertWatchedAccount('exampleaccount', '123')
    expect(store.getWatchedUserId('exampleaccount')).toBe('123')
  })
})

describe('matches', () => {
  it('logs a pending match and lists it', () => {
    const id = store.logMatch({
      tweetId: '555',
      spammerId: '42',
      spammerUsername: 'spammer',
      watchedUserId: '123',
      keyword: 'reset',
      action: 'mute',
    })
    const pending = store.getPendingMatches()
    expect(pending).toHaveLength(1)
    expect(pending[0]?.id).toBe(id)
    expect(pending[0]?.status).toBe('pending')
  })

  it('marks a match actioned', () => {
    const id = store.logMatch({
      tweetId: '555',
      spammerId: '42',
      spammerUsername: 'spammer',
      watchedUserId: '123',
      keyword: 'reset',
      action: 'mute',
    })
    store.markActioned(id, '42', 'mute')
    expect(store.getPendingMatches()).toHaveLength(0)
    expect(store.hasActioned('42')).toBe(true)
  })
})

describe('protected users', () => {
  it('records pre-existing mutes and reports them', () => {
    store.setProtectedUsers(['7', '8'])
    expect(store.isProtected('7')).toBe(true)
    expect(store.isProtected('9')).toBe(false)
  })
})

describe('spend ledger', () => {
  it('accumulates spend within the same UTC day', () => {
    store.recordSpend(0.005)
    store.recordSpend(0.015)
    expect(store.getSpendToday()).toBeCloseTo(0.02, 6)
  })

  it('buckets by UTC day', () => {
    const late = new Store(
      join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'),
      fixedClock('2026-08-04T23:59:59.000Z'),
    )
    late.recordSpend(1)
    expect(late.getSpendToday()).toBe(1)
  })
})

describe('actions in window', () => {
  it('counts actions within the trailing hour', () => {
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    expect(store.countActionsSince(new Date('2026-08-04T11:00:00.000Z'))).toBe(2)
    expect(store.countActionsSince(new Date('2026-08-04T12:30:00.000Z'))).toBe(0)
  })
})

describe('poller lease', () => {
  it('grants a lease and refuses a second holder', () => {
    expect(store.acquireLease('a', 60)).toBe(true)
    expect(store.acquireLease('b', 60)).toBe(false)
  })

  it('allows the same holder to renew', () => {
    expect(store.acquireLease('a', 60)).toBe(true)
    expect(store.acquireLease('a', 60)).toBe(true)
  })

  it('allows a different holder to take over an expired lease', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db')
    const early = new Store(dbPath, fixedClock('2026-08-04T12:00:00.000Z'))
    expect(early.acquireLease('a', 60)).toBe(true)

    const late = new Store(dbPath, fixedClock('2026-08-04T12:01:01.000Z'))
    expect(late.acquireLease('b', 60)).toBe(true)
  })
})

describe('completeSetup', () => {
  it('persists tokens, protected users, follow allowlist, and spend together', () => {
    store.completeSetup(
      {
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: new Date('2026-08-04T14:00:00.000Z'),
        scopes: ['tweet.read'],
      },
      ['7', '8'],
      ['20', '21'],
      0.016,
    )
    expect(store.getTokens()?.accessToken).toBe('a')
    expect(store.isProtected('7')).toBe(true)
    expect(store.isProtected('8')).toBe(true)
    expect(store.isFollowed('20')).toBe(true)
    expect(store.isFollowed('21')).toBe(true)
    expect(store.getSpendToday()).toBeCloseTo(0.016, 6)
  })

  // Forces an inner write to throw (better-sqlite3 rejects non-bindable
  // values at bind time) to prove the whole savepoint chain rolls back —
  // including saveTokens, which ran first.
  it('rolls back everything, including tokens, when an inner write fails', () => {
    expect(() =>
      store.completeSetup(
        {
          accessToken: 'a',
          refreshToken: 'r',
          expiresAt: new Date('2026-08-04T14:00:00.000Z'),
          scopes: ['tweet.read'],
        },
        ['7', {} as unknown as string],
        ['20'],
        0.01,
      ),
    ).toThrow()
    expect(store.getTokens()).toBeNull()
    expect(store.isProtected('7')).toBe(false)
    expect(store.isFollowed('20')).toBe(false)
    expect(store.getSpendToday()).toBe(0)
  })
})

describe('follow allowlist refresh staleness', () => {
  it('returns null on a fresh database', () => {
    expect(store.followAllowlistRefreshedAt()).toBeNull()
  })

  it('returns the write time after setFollowAllowlist', () => {
    store.setFollowAllowlist(['20', '21'])
    expect(store.followAllowlistRefreshedAt()).toEqual(new Date('2026-08-04T12:00:00.000Z'))
  })
})

describe('re-actioning after undo', () => {
  it('clears undone_at so hasActioned reports true again', () => {
    store.logAction('1', 'mute')

    // Simulate the undo Task 11 will perform, via a direct connection to the
    // same file — Store itself has no undo method yet.
    const raw = new Database(dbPath)
    raw
      .prepare('UPDATE actioned_users SET undone_at = ? WHERE user_id = ?')
      .run('2026-08-04T12:15:00.000Z', '1')
    raw.close()
    expect(store.hasActioned('1')).toBe(false)

    store.logAction('1', 'mute')
    expect(store.hasActioned('1')).toBe(true)
  })
})

describe('file permissions', () => {
  it.skipIf(process.platform === 'win32')(
    'keeps the database and its WAL sidecars readable only by the owner',
    () => {
      // umask 0 so SQLite would otherwise create world-readable files.
      const previous = process.umask(0)
      try {
        const path = join(mkdtempSync(join(tmpdir(), 'x-mute-perms-')), 'state.db')
        const opened = new Store(path, clock)
        try {
          for (const file of [path, `${path}-wal`, `${path}-shm`]) {
            expect(existsSync(file), file).toBe(true)
            expect(statSync(file).mode & 0o777, file).toBe(0o600)
          }
        } finally {
          opened.close()
        }
      } finally {
        process.umask(previous)
      }
    },
  )
})
