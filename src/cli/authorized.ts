import { type Clock, systemClock } from '../clock.js'
import { Store } from '../store/store.js'
import { createClient } from '../x-client/client.js'
import type { XClient } from '../x-client/types.js'
import { statePath } from './paths.js'

export interface AuthorizedContext {
  store: Store
  client: XClient
  clock: Clock
}

/**
 * Opens the state store, refuses to continue without stored tokens, builds an
 * X client that persists rotated tokens back to the store, and always closes
 * the store. Every command that acts on X goes through here.
 */
export async function withAuthorizedStore<T>(
  command: (context: AuthorizedContext) => Promise<T>,
): Promise<T> {
  const clock = systemClock
  const store = new Store(statePath(), clock)
  try {
    const tokens = store.getTokens()
    if (!tokens) throw new Error('Not authorized. Run `x-mute setup` first.')
    const client = createClient({
      tokens,
      clock,
      onTokensRefreshed: (next) => store.saveTokens(next),
    })
    return await command({ store, client, clock })
  } finally {
    store.close()
  }
}
