import { systemClock } from '../clock.js'
import { Store } from '../store/store.js'
import { statePath } from './paths.js'

export function showStatus(): void {
  const store = new Store(statePath(), systemClock)
  try {
    const status = store.getStatus()
    console.log(`spend today (UTC):  $${status.spendToday.toFixed(4)}`)
    console.log(`actions last hour:  ${status.actionsLastHour}`)
    console.log(`pending matches:    ${status.pendingMatches}`)
    console.log(`queued review items: ${status.queuedBlocks}`)
  } finally {
    store.close()
  }
}
