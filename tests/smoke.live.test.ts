import { describe, expect, it } from 'vitest'

const enabled = process.env.X_MUTE_LIVE_SMOKE === '1'

describe.skipIf(!enabled)('live smoke', () => {
  it('refuses to run in CI', () => {
    expect(process.env.CI).toBeFalsy()
  })

  it('returns results for a real prefiltered query and reports cost', async () => {
    const { systemClock } = await import('../src/clock.js')
    const { Store } = await import('../src/store/store.js')
    const { createClient } = await import('../src/x-client/client.js')
    const { statePath } = await import('../src/cli/paths.js')

    const store = new Store(statePath(), systemClock)
    const tokens = store.getTokens()
    expect(tokens, 'run `x-mute setup` before the smoke test').not.toBeNull()

    const client = createClient({
      tokens: tokens!,
      clock: systemClock,
      onTokensRefreshed: (next) => store.saveTokens(next),
    })

    const { loadConfig } = await import('../src/config/load.js')
    const { buildQueries } = await import('../src/query-builder/build.js')
    const { costOf } = await import('../src/x-client/cost.js')

    const query =
      process.env.X_MUTE_SMOKE_QUERY ?? buildQueries(loadConfig('rules.example.yaml').watched)[0]!.query
    const result = await client.searchReplies(query, undefined, 1)

    console.log(`query: ${query}`)
    console.log(`posts read: ${result.postsRead} (≈ $${costOf('postRead', result.postsRead).toFixed(4)})`)
    console.log(`truncated: ${result.truncated}`)
    for (const reply of result.replies.slice(0, 5)) {
      console.log(`  @${reply.authorUsername}: ${reply.text.replace(/\s+/g, ' ').slice(0, 80)}`)
    }

    // The whole cost model rests on X filtering server-side. If replies come
    // back that do not contain the keyword, the prefilter is not working and
    // costs are ~40x higher than designed.
    expect(result.postsRead).toBeLessThanOrEqual(100)
    store.close()
  })
})
