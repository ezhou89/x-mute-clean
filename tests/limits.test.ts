import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { fixedClock } from '../src/clock.js'
import { BreakerTripped, Limits } from '../src/limits/limits.js'
import { Store } from '../src/store/store.js'

const clock = fixedClock('2026-08-04T12:00:00.000Z')
const CONFIG = { maxActionsPerCycle: 2, maxActionsPerHour: 3, maxSpendUsdPerDay: 1 }
let store: Store
let limits: Limits

beforeEach(() => {
  store = new Store(join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'), clock)
  limits = new Limits(store, clock, CONFIG)
})

describe('spend breaker', () => {
  it('permits spend under the ceiling', () => {
    store.recordSpend(0.5)
    expect(() => limits.checkSpend()).not.toThrow()
  })

  it('trips at the ceiling', () => {
    store.recordSpend(1)
    expect(() => limits.checkSpend()).toThrow(BreakerTripped)
  })
})

describe('action breaker', () => {
  it('trips after the per-cycle cap', () => {
    limits.recordAction()
    limits.recordAction()
    expect(() => limits.checkAction()).toThrow(/cycle/)
  })

  it('resets the cycle counter', () => {
    limits.recordAction()
    limits.recordAction()
    limits.resetCycle()
    expect(() => limits.checkAction()).not.toThrow()
  })

  it('trips on the trailing-hour cap across cycles', () => {
    for (let i = 0; i < 3; i += 1) store.logAction(String(i), 'mute')
    limits.resetCycle()
    expect(() => limits.checkAction()).toThrow(/hour/)
  })

  it('ignores actions older than one hour', () => {
    const past = new Store(
      join(mkdtempSync(join(tmpdir(), 'x-mute-')), 'state.db'),
      fixedClock('2026-08-04T09:00:00.000Z'),
    )
    for (let i = 0; i < 5; i += 1) past.logAction(String(i), 'mute')
    expect(() => new Limits(past, clock, CONFIG).checkAction()).not.toThrow()
  })
})
