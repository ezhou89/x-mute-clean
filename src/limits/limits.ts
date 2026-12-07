import type { Clock } from '../clock.js'
import type { Config } from '../config/schema.js'
import type { Store } from '../store/store.js'

const HOUR_MS = 3_600_000

export class BreakerTripped extends Error {
  constructor(public readonly reason: string) {
    super(reason)
    this.name = 'BreakerTripped'
  }
}

export class Limits {
  private actionsThisCycle = 0

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Config['limits'],
  ) {}

  checkSpend(): void {
    const spent = this.store.getSpendToday()
    if (spent >= this.config.maxSpendUsdPerDay) {
      throw new BreakerTripped(
        `daily spend ceiling reached: $${spent.toFixed(3)} >= $${this.config.maxSpendUsdPerDay}`,
      )
    }
  }

  checkAction(): void {
    if (this.actionsThisCycle >= this.config.maxActionsPerCycle) {
      throw new BreakerTripped(`action cap for this cycle reached: ${this.config.maxActionsPerCycle}`)
    }
    const since = new Date(this.clock.now().getTime() - HOUR_MS)
    const recent = this.store.countActionsSince(since)
    if (recent >= this.config.maxActionsPerHour) {
      throw new BreakerTripped(`action cap for the trailing hour reached: ${this.config.maxActionsPerHour}`)
    }
  }

  /**
   * Callers MUST also persist the action via Store.markActioned/logAction in the
   * same operation. The per-cycle count lives here in memory; the per-hour cap is
   * read from the store. Updating one without the other silently disables a
   * safety rail. Actor.apply is the single place that owns this pairing.
   */
  recordAction(): void {
    this.actionsThisCycle += 1
  }

  resetCycle(): void {
    this.actionsThisCycle = 0
  }
}
