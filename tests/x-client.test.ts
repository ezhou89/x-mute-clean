import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixedClock } from '../src/clock.js'
import { costOf } from '../src/x-client/cost.js'
import { createClient } from '../src/x-client/client.js'

// Every mute/block/list action resolves the operator's own user id first via
// GET /2/users/me. The brief's fixtures didn't mock this endpoint — added
// here as a default handler so it doesn't have to be repeated per test.
const server = setupServer(
  http.get('https://api.x.com/2/users/me', () => HttpResponse.json({ data: { id: '999' } })),
)
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const clock = fixedClock('2026-08-04T12:00:00.000Z')

function tokens(overrides: Partial<{ expiresAt: Date; scopes: string[] }> = {}) {
  return {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: overrides.expiresAt ?? new Date('2026-08-04T14:00:00.000Z'),
    scopes:
      overrides.scopes ??
      ['tweet.read', 'users.read', 'mute.write', 'block.write', 'follows.read', 'offline.access'],
  }
}

// refreshOAuth2Token requires a client ID. Real usage reads it from the
// environment (set by `x-mute setup`); tests pass it explicitly via
// ClientOptions.clientId instead of mutating process.env, which would leak
// across the worker.
function makeClient(overrides: Partial<Parameters<typeof createClient>[0]> = {}) {
  return createClient({
    tokens: tokens(),
    clock,
    onTokensRefreshed: vi.fn(),
    clientId: 'test-client-id',
    ...overrides,
  })
}

describe('costOf', () => {
  it('prices post reads', () => {
    expect(costOf('postRead', 10)).toBeCloseTo(0.05, 6)
  })
  it('prices interaction writes', () => {
    expect(costOf('interactionWrite', 2)).toBeCloseTo(0.03, 6)
  })
  it('prices list reads', () => {
    expect(costOf('listRead', 100)).toBeCloseTo(0.1, 6)
  })
})

describe('searchReplies', () => {
  it('maps results and reports posts read', async () => {
    server.use(
      http.get('https://api.x.com/2/tweets/search/recent', () =>
        HttpResponse.json({
          data: [
            { id: '900', text: 'reset', author_id: '42', in_reply_to_user_id: '123' },
          ],
          includes: { users: [{ id: '42', username: 'spammer' }] },
          meta: { result_count: 1 },
        }),
      ),
    )
    const client = makeClient()
    const result = await client.searchReplies('(to:x) (reset)', undefined, 1)
    expect(result.replies[0]?.authorUsername).toBe('spammer')
    expect(result.replies[0]?.id).toBe('900')
    expect(result.postsRead).toBe(1)
  })

  it('stops after the page cap', async () => {
    let calls = 0
    server.use(
      http.get('https://api.x.com/2/tweets/search/recent', () => {
        calls += 1
        return HttpResponse.json({
          data: [{ id: `90${calls}`, text: 'reset', author_id: '42', in_reply_to_user_id: '123' }],
          includes: { users: [{ id: '42', username: 'spammer' }] },
          meta: { result_count: 1, next_token: 'more' },
        })
      }),
    )
    const client = makeClient()
    const result = await client.searchReplies('(to:x) (reset)', undefined, 2)
    expect(calls).toBe(2)
    expect(result.truncated).toBe(true)
  })

  it('returns empty on no results', async () => {
    server.use(
      http.get('https://api.x.com/2/tweets/search/recent', () =>
        HttpResponse.json({ meta: { result_count: 0 } }),
      ),
    )
    const client = makeClient()
    const result = await client.searchReplies('(to:x) (reset)', undefined, 1)
    expect(result.replies).toEqual([])
    expect(result.postsRead).toBe(0)
  })

  it('reports not truncated when pagination exhausts naturally', async () => {
    server.use(
      http.get('https://api.x.com/2/tweets/search/recent', () =>
        HttpResponse.json({
          data: [{ id: '900', text: 'reset', author_id: '42', in_reply_to_user_id: '123' }],
          includes: { users: [{ id: '42', username: 'spammer' }] },
          meta: { result_count: 1 },
        }),
      ),
    )
    const client = makeClient()
    const result = await client.searchReplies('(to:x) (reset)', undefined, 2)
    expect(result.truncated).toBe(false)
  })
})

describe('mute', () => {
  it('treats 404 as terminal success (deleted account)', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ title: 'Not Found' }, { status: 404 }),
      ),
    )
    const client = makeClient()
    await expect(client.mute('42')).resolves.toBeUndefined()
  })

  it('treats 403 as terminal success (suspended account)', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ title: 'Forbidden' }, { status: 403 }),
      ),
    )
    const client = makeClient()
    await expect(client.mute('42')).resolves.toBeUndefined()
  })

  it('propagates a 500', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ title: 'Server Error' }, { status: 500 }),
      ),
    )
    const client = makeClient()
    await expect(client.mute('42')).rejects.toMatchObject({ code: 500 })
  })

  it('rejects with a clear error when the token is missing the required scope', async () => {
    const client = makeClient({ tokens: tokens({ scopes: ['tweet.read'] }) })
    await expect(client.mute('42')).rejects.toThrow(/scope/)
  })

  it('works when destructured off the client (no `this` binding)', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ data: { muting: true } }),
      ),
    )
    const { mute } = makeClient()
    await expect(mute('42')).resolves.toBeUndefined()
  })
})

describe('block', () => {
  it('posts to the operator\'s blocking endpoint', async () => {
    let path = ''
    let body: unknown = null
    server.use(
      http.post('https://api.x.com/2/users/:id/blocking', async ({ request }) => {
        path = new URL(request.url).pathname
        body = await request.json()
        return HttpResponse.json({ data: { blocking: true } })
      }),
    )
    await makeClient().block('42')
    expect(path).toBe('/2/users/999/blocking')
    expect(body).toEqual({ target_user_id: '42' })
  })

  it('treats 404 as terminal success', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/blocking', () =>
        HttpResponse.json({ title: 'Not Found' }, { status: 404 }),
      ),
    )
    await expect(makeClient().block('42')).resolves.toBeUndefined()
  })

  it('treats 403 as terminal success', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/blocking', () =>
        HttpResponse.json({ title: 'Forbidden' }, { status: 403 }),
      ),
    )
    await expect(makeClient().block('42')).resolves.toBeUndefined()
  })

  it('propagates a 500', async () => {
    server.use(
      http.post('https://api.x.com/2/users/:id/blocking', () =>
        HttpResponse.json({ title: 'Server Error' }, { status: 500 }),
      ),
    )
    await expect(makeClient().block('42')).rejects.toMatchObject({ code: 500 })
  })

  it('rejects when the token is missing block.write', async () => {
    const client = makeClient({ tokens: tokens({ scopes: ['tweet.read', 'mute.write'] }) })
    await expect(client.block('42')).rejects.toThrow(/block\.write/)
  })
})

describe('unmute', () => {
  it('treats 404 as terminal success (already unmuted / deleted account)', async () => {
    server.use(
      http.delete('https://api.x.com/2/users/:id/muting/:target', () =>
        HttpResponse.json({ title: 'Not Found' }, { status: 404 }),
      ),
    )
    const client = makeClient()
    await expect(client.unmute('999', '42')).resolves.toBeUndefined()
  })

  it('treats 403 as terminal success (suspended account)', async () => {
    server.use(
      http.delete('https://api.x.com/2/users/:id/muting/:target', () =>
        HttpResponse.json({ title: 'Forbidden' }, { status: 403 }),
      ),
    )
    const client = makeClient()
    await expect(client.unmute('999', '42')).resolves.toBeUndefined()
  })

  it('propagates a 500', async () => {
    server.use(
      http.delete('https://api.x.com/2/users/:id/muting/:target', () =>
        HttpResponse.json({ title: 'Server Error' }, { status: 500 }),
      ),
    )
    const client = makeClient()
    await expect(client.unmute('999', '42')).rejects.toMatchObject({ code: 500 })
  })
})

describe('unmute scope and path', () => {
  it('deletes the given operator\'s muting entry', async () => {
    let path = ''
    server.use(
      http.delete('https://api.x.com/2/users/:id/muting/:target', ({ request }) => {
        path = new URL(request.url).pathname
        return HttpResponse.json({ data: { muting: false } })
      }),
    )
    await makeClient().unmute('999', '42')
    expect(path).toBe('/2/users/999/muting/42')
  })

  it('rejects when the token is missing mute.write', async () => {
    const client = makeClient({ tokens: tokens({ scopes: ['tweet.read'] }) })
    await expect(client.unmute('999', '42')).rejects.toThrow(/mute\.write/)
  })
})

describe('getFollowingIds', () => {
  it('pages through pagination_token until exhausted', async () => {
    const paginationTokensSeen: (string | null)[] = []
    server.use(
      http.get('https://api.x.com/2/users/:id/following', ({ request }) => {
        const url = new URL(request.url)
        const paginationToken = url.searchParams.get('pagination_token')
        paginationTokensSeen.push(paginationToken)
        if (!paginationToken) {
          return HttpResponse.json({
            data: [{ id: '1' }, { id: '2' }],
            meta: { result_count: 2, next_token: 'page-2' },
          })
        }
        return HttpResponse.json({
          data: [{ id: '3' }, { id: '4' }],
          meta: { result_count: 2 },
        })
      }),
    )
    const client = makeClient()
    const ids = await client.getFollowingIds()
    expect(ids).toEqual(['1', '2', '3', '4'])
    expect(paginationTokensSeen).toEqual([null, 'page-2'])
  })
})

describe('token refresh', () => {
  it('persists rotated tokens BEFORE using the new access token', async () => {
    const order: string[] = []
    server.use(
      http.post('https://api.x.com/2/oauth2/token', () => {
        order.push('refresh')
        return HttpResponse.json({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 7200,
          scope: 'tweet.read users.read mute.write block.write follows.read offline.access',
        })
      }),
      http.post('https://api.x.com/2/users/:id/muting', () => {
        order.push('mute')
        return HttpResponse.json({ data: { muting: true } })
      }),
    )
    const onTokensRefreshed = vi.fn(() => {
      order.push('persist')
    })
    const client = makeClient({
      tokens: tokens({ expiresAt: new Date('2026-08-04T11:00:00.000Z') }),
      onTokensRefreshed,
    })
    await client.mute('42')
    expect(order).toEqual(['refresh', 'persist', 'mute'])
    expect(onTokensRefreshed).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'new-refresh' }),
    )
  })

  it('refreshes when the token expires within the 60s skew margin', async () => {
    let refreshes = 0
    server.use(
      http.post('https://api.x.com/2/oauth2/token', () => {
        refreshes += 1
        return HttpResponse.json({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 7200,
          scope: 'tweet.read',
        })
      }),
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ data: { muting: true } }),
      ),
    )
    const client = makeClient({
      tokens: tokens({ expiresAt: new Date('2026-08-04T12:00:30.000Z') }),
    })
    await client.mute('42')
    expect(refreshes).toBe(1)
  })

  it('single-flights concurrent refreshes', async () => {
    let refreshes = 0
    server.use(
      http.post('https://api.x.com/2/oauth2/token', async () => {
        refreshes += 1
        return HttpResponse.json({
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          expires_in: 7200,
          scope: 'tweet.read',
        })
      }),
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ data: { muting: true } }),
      ),
    )
    const client = makeClient({
      tokens: tokens({ expiresAt: new Date('2026-08-04T11:00:00.000Z') }),
    })
    await Promise.all([client.mute('1'), client.mute('2'), client.mute('3')])
    expect(refreshes).toBe(1)
  })

  it('single-flights concurrent users/me lookups', async () => {
    let meRequests = 0
    server.use(
      http.get('https://api.x.com/2/users/me', () => {
        meRequests += 1
        return HttpResponse.json({ data: { id: '999' } })
      }),
      http.post('https://api.x.com/2/users/:id/muting', () =>
        HttpResponse.json({ data: { muting: true } }),
      ),
    )
    const client = makeClient()
    await Promise.all([client.mute('1'), client.mute('2'), client.mute('3')])
    expect(meRequests).toBe(1)
  })
})
