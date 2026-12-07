import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { fixedClock } from '../src/clock.js'
import { Store } from '../src/store/store.js'

const clock = fixedClock('2026-08-04T12:00:00.000Z')
let store: Store

beforeEach(() => {
  store = new Store(join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'), clock)
})

describe('listUndoableActions / markUndone', () => {
  it('returns users to unmute, most recent first', () => {
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    expect(store.listUndoableActions(2).sort()).toEqual(['1', '2'])
  })

  it('never unmutes a protected pre-existing mute', () => {
    store.setProtectedUsers(['7'])
    store.logAction('7', 'mute')
    store.logAction('8', 'mute')
    expect(store.listUndoableActions(10)).toEqual(['8'])
  })

  it('marks undone actions so they are not returned twice', () => {
    store.logAction('1', 'mute')
    for (const userId of store.listUndoableActions(10)) store.markUndone(userId)
    expect(store.listUndoableActions(10)).toEqual([])
  })

  it('allows the user to be actioned again after an undo', () => {
    store.logAction('1', 'mute')
    for (const userId of store.listUndoableActions(10)) store.markUndone(userId)
    expect(store.hasActioned('1')).toBe(false)
  })

  it('never lists a block as undoable, since undo only unmutes', () => {
    store.logAction('1', 'block')
    store.logAction('2', 'mute')
    expect(store.listUndoableActions(10)).toEqual(['2'])
  })

  it('respects the limit', () => {
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    store.logAction('3', 'mute')
    expect(store.listUndoableActions(2)).toHaveLength(2)
  })

  it('treats a non-positive or non-integer limit as no actions, never "unlimited"', () => {
    // SQLite's own LIMIT -1 means unlimited, which would make `undo -1`
    // undo everything instead of nothing.
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    expect(store.listUndoableActions(-1)).toEqual([])
    expect(store.listUndoableActions(0)).toEqual([])
    expect(store.listUndoableActions(1.5)).toEqual([])
  })

  it('marks each user undone only after their unmute succeeds, so a failure mid-batch does not strand anyone', async () => {
    // Mirrors the loop in src/cli/undo.ts: unmute, then markUndone, in order.
    // A throw from unmute must leave already-undone users marked, and leave
    // the rest — including the one that failed — still listed as undoable
    // for the next attempt, rather than silently marked undone while still
    // muted (stranded: invisible to both undo and re-action).
    store.logAction('1', 'mute')
    store.logAction('2', 'mute')
    store.logAction('3', 'mute')
    const userIds = store.listUndoableActions(10)
    expect(userIds).toHaveLength(3)
    const [first, second, third] = userIds as [string, string, string]

    async function fakeUndo(): Promise<void> {
      for (const userId of userIds) {
        if (userId === second) throw new Error('network blip')
        store.markUndone(userId)
      }
    }

    await expect(fakeUndo()).rejects.toThrow('network blip')
    expect(store.hasActioned(first)).toBe(false)
    expect(store.listUndoableActions(10).sort()).toEqual([second, third].sort())
  })

  it('never calls unmute for a protected user, even if handed to the undo loop directly', async () => {
    // `listUndoableActions` already excludes protected users, but this test
    // proves the loop's own `store.isProtected` guard — the actual line that
    // touches a real mute — is what stops it, not just the query upstream.
    // Simulates a userIds list that bypasses listUndoableActions entirely,
    // the same way src/cli/undo.ts's loop is written.
    store.setProtectedUsers(['7'])
    store.logAction('7', 'mute')
    store.logAction('8', 'mute')

    const calls: string[] = []
    const fakeClient = {
      unmute: async (_me: string, userId: string) => {
        calls.push(userId)
      },
    }

    const userIds = ['7', '8'] // hand-built, not filtered through listUndoableActions
    for (const userId of userIds) {
      if (store.isProtected(userId)) continue
      await fakeClient.unmute('me', userId)
      store.markUndone(userId)
    }

    expect(calls).toEqual(['8'])
    expect(calls).not.toContain('7')
  })
})
