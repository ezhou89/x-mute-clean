import { describe, expect, it } from 'vitest'
import { fixedClock, systemClock } from '../src/clock.js'

describe('clock', () => {
  it('fixedClock returns the same instant every call', () => {
    const clock = fixedClock('2026-08-04T12:00:00.000Z')
    expect(clock.now().toISOString()).toBe('2026-08-04T12:00:00.000Z')
    expect(clock.now().toISOString()).toBe('2026-08-04T12:00:00.000Z')
  })

  it('systemClock returns a Date', () => {
    expect(systemClock.now()).toBeInstanceOf(Date)
  })
})
