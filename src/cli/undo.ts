import { costOf } from '../x-client/cost.js'
import { withAuthorizedStore } from './authorized.js'

export async function undo(limit: number): Promise<void> {
  await withAuthorizedStore(async ({ store, client }) => {
    const userIds = store.listUndoableActions(limit)
    const me = await client.getMyUserId()
    store.recordSpend(costOf('ownRead', 1))
    let undone = 0
    for (const userId of userIds) {
      // Defence in depth: `listUndoableActions` already excludes protected
      // users, but this is the only line that touches a real mute, so the
      // rail is re-checked here too — the harm from unmuting someone the
      // operator muted by hand is silent and irreversible, and must not rest
      // on a single caller getting the query right.
      if (store.isProtected(userId)) {
        console.warn(`skipping ${userId}: muted before x-mute ran`)
        continue
      }
      // Mark each user done only after their unmute actually succeeds. If an
      // unmute throws partway through the batch, the users already unmuted
      // stay marked, and the rest remain listed by `listUndoableActions` for
      // the next attempt — never stranded in between.
      await client.unmute(me, userId)
      store.markUndone(userId)
      store.recordSpend(costOf('interactionWrite', 1))
      undone += 1
      console.log(`unmuted ${userId}`)
    }
    console.log(`Undid ${undone} action(s). Pre-existing mutes were not touched.`)
  })
}
