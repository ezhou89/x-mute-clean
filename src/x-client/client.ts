import { TwitterApi } from 'twitter-api-v2'
import type { Clock } from '../clock.js'
import type { Tokens } from '../store/store.js'
import type { ReplyResult, SearchResult, XClient } from './types.js'

// Response shapes for the raw v2 endpoints we call. `v2.get` is untyped
// (`any`) in twitter-api-v2, so these name only the fields x-mute reads.
interface MeResponse {
  data?: { id?: unknown }
}

interface UserListPage {
  data?: Array<{ id: string; username: string }>
  meta?: { next_token?: string }
}

interface SearchPage {
  data?: Array<{
    id: string
    text: string
    author_id: string
    in_reply_to_user_id?: string
    created_at?: string
    referenced_tweets?: Array<{ type: string; id: string }>
  }>
  includes?: { users?: Array<{ id: string; username: string }> }
  meta?: { next_token?: string }
}

const SKEW_MS = 60_000
// 20 pages x 1000 = 20k accounts; a bound, not an expected limit.
const MAX_LIST_PAGES = 20

export interface ClientOptions {
  tokens: Tokens
  clock: Clock
  onTokensRefreshed: (tokens: Tokens) => void
  clientId?: string
}

export function createClient(options: ClientOptions): XClient {
  let tokens = options.tokens
  let refreshInFlight: Promise<void> | null = null
  // Memoized AND single-flighted: the operator's own id never changes for the
  // life of the process, and `users/me` has a low rate limit (75/15min), so N
  // concurrent actions must not each issue their own lookup. Only the first
  // call is a real (billed) request, so each command charges ownRead once.
  let myUserId: string | null = null
  let myUserIdInFlight: Promise<string> | null = null

  function expired(): boolean {
    return tokens.expiresAt.getTime() - SKEW_MS <= options.clock.now().getTime()
  }

  /** Fails fast and locally rather than letting X answer 403, which is ambiguous. */
  function requireScope(scope: string): void {
    if (!tokens.scopes.includes(scope)) {
      throw new Error(
        `The stored token is missing the "${scope}" scope. Re-run \`x-mute setup\` and approve every permission.`,
      )
    }
  }

  async function refresh(): Promise<void> {
    const clientId = options.clientId ?? process.env.X_CLIENT_ID
    if (!clientId) throw new Error('X_CLIENT_ID is not set. Run `x-mute setup`.')

    const refreshed = await new TwitterApi({ clientId }).refreshOAuth2Token(tokens.refreshToken)
    const next: Tokens = {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
      expiresAt: new Date(options.clock.now().getTime() + refreshed.expiresIn * 1000),
      scopes: refreshed.scope,
    }
    // Persist BEFORE the new access token is used for anything. X rotates the
    // refresh token on every use; using the access token first and then crashing
    // kills the old refresh token and locks the installation out permanently.
    try {
      options.onTokensRefreshed(next)
    } catch (error) {
      throw new Error(
        `Failed to persist rotated OAuth tokens; the previous refresh token is now dead. ` +
          `Re-run \`x-mute setup\` to reauthorize. Cause: ${
            error instanceof Error ? error.message : String(error)
          }`,
      )
    }
    tokens = next
  }

  async function api(): Promise<TwitterApi> {
    if (expired()) {
      refreshInFlight ??= refresh().finally(() => {
        refreshInFlight = null
      })
      await refreshInFlight
    }
    return new TwitterApi(tokens.accessToken)
  }

  async function getMyUserId(): Promise<string> {
    if (myUserId !== null) return myUserId
    myUserIdInFlight ??= (async () => {
      const client = await api()
      const me = await client.v2.get<MeResponse>('users/me')
      const id = me.data?.id
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('X returned no user id for the authorized account. Re-run `x-mute setup`.')
      }
      myUserId = id
      return id
    })().finally(() => {
      myUserIdInFlight = null
    })
    return myUserIdInFlight
  }

  /**
   * 404 means the target is gone. 403 usually means suspended, but X also
   * returns it for app-level permission problems — so it is logged rather than
   * swallowed silently. A missing scope is caught earlier by requireScope.
   */
  function isTerminalTargetError(error: unknown, userId: string): boolean {
    const code = (error as { code?: number }).code
    if (code === 404) return true
    if (code === 403) {
      const detail = (error as { data?: { detail?: string } }).data?.detail ?? 'no detail'
      console.warn(`x-mute: 403 acting on user ${userId} (likely suspended): ${detail}`)
      return true
    }
    return false
  }

  /** Awaits a mute/unmute/block write, treating a gone or suspended target as done. */
  async function writeToTarget(userId: string, request: Promise<unknown>): Promise<void> {
    try {
      await request
    } catch (error) {
      if (isTerminalTargetError(error, userId)) return
      throw error
    }
  }

  /** Pages a v2 user list to completion. Truncating the follow allowlist would
   *  mute people the operator follows, so this must not stop at page one. */
  async function fetchAllUserIds(path: string): Promise<string[]> {
    const client = await api()
    const ids: string[] = []
    let paginationToken: string | undefined
    let pages = 0

    do {
      const page = await client.v2.get<UserListPage>(path, {
        max_results: 1000,
        ...(paginationToken ? { pagination_token: paginationToken } : {}),
      })
      for (const user of page.data ?? []) ids.push(user.id)
      paginationToken = page.meta?.next_token
      pages += 1
    } while (paginationToken && pages < MAX_LIST_PAGES)

    if (paginationToken) {
      console.warn(
        `x-mute: ${path} exceeded ${MAX_LIST_PAGES} pages (${ids.length} ids). List is truncated.`,
      )
    }
    return ids
  }

  return {
    async searchReplies(query, sinceId, maxPages): Promise<SearchResult> {
      const client = await api()
      const replies: ReplyResult[] = []
      let nextToken: string | undefined
      let pages = 0

      while (pages < maxPages) {
        const page = await client.v2.get<SearchPage>('tweets/search/recent', {
          query,
          max_results: 100,
          ...(sinceId ? { since_id: sinceId } : {}),
          ...(nextToken ? { next_token: nextToken } : {}),
          // created_at + referenced_tweets are fields on the matched tweet itself
          // (no referenced_tweets.id expansion) so parent id is free; we derive
          // parent time from the snowflake id without an extra post read.
          'tweet.fields': 'author_id,in_reply_to_user_id,created_at,referenced_tweets',
          expansions: 'author_id',
          'user.fields': 'username',
        })
        pages += 1

        const usernames = new Map<string, string>(
          (page.includes?.users ?? []).map((user) => [
            user.id,
            user.username,
          ]),
        )
        for (const tweet of page.data ?? []) {
          const parent = tweet.referenced_tweets?.find((r) => r.type === 'replied_to')
          replies.push({
            id: tweet.id,
            text: tweet.text,
            authorId: tweet.author_id,
            authorUsername: usernames.get(tweet.author_id) ?? '',
            inReplyToUserId: tweet.in_reply_to_user_id ?? null,
            createdAt: tweet.created_at ?? null,
            parentTweetId: parent?.id ?? null,
          })
        }

        nextToken = page.meta?.next_token
        if (!nextToken) break
      }

      return { replies, postsRead: replies.length, truncated: Boolean(nextToken) }
    },

    async mute(userId) {
      requireScope('mute.write')
      const client = await api()
      const me = await getMyUserId()
      await writeToTarget(userId, client.v2.post(`users/${me}/muting`, { target_user_id: userId }))
    },

    async unmute(myUserIdArg, userId) {
      requireScope('mute.write')
      const client = await api()
      await writeToTarget(userId, client.v2.delete(`users/${myUserIdArg}/muting/${userId}`))
    },

    async block(userId) {
      requireScope('block.write')
      const client = await api()
      const me = await getMyUserId()
      await writeToTarget(userId, client.v2.post(`users/${me}/blocking`, { target_user_id: userId }))
    },

    async getMutedIds() {
      requireScope('mute.read')
      const me = await getMyUserId()
      return fetchAllUserIds(`users/${me}/muting`)
    },

    async getFollowingIds() {
      requireScope('follows.read')
      const me = await getMyUserId()
      return fetchAllUserIds(`users/${me}/following`)
    },

    async resolveUsernames(usernames) {
      const client = await api()
      const resolved = new Map<string, string>()
      for (let i = 0; i < usernames.length; i += 100) {
        const batch = usernames.slice(i, i + 100)
        const response = await client.v2.get<UserListPage>('users/by', { usernames: batch.join(',') })
        for (const user of response.data ?? []) resolved.set(user.username.toLowerCase(), user.id)
      }
      return resolved
    },

    getMyUserId,
  }
}
