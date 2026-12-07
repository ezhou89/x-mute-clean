import { createServer, type Server } from 'node:http'
import { TwitterApi } from 'twitter-api-v2'
import { systemClock } from '../clock.js'
import { Store, type Tokens } from '../store/store.js'
import { createClient } from '../x-client/client.js'
import { costOf } from '../x-client/cost.js'
import { statePath } from './paths.js'

const CALLBACK_HOST = '127.0.0.1'
const CALLBACK_PORT = 8723
const CALLBACK_URL = `http://${CALLBACK_HOST}:${CALLBACK_PORT}/callback`
const AUTHORIZATION_TIMEOUT_MS = 300_000

export function requiredScopes(): string[] {
  return [
    'tweet.read',
    'users.read',
    'mute.read',
    'mute.write',
    'block.write',
    'follows.read',
    'offline.access',
  ]
}

export function missingScopes(granted: string[]): string[] {
  const have = new Set(granted)
  return requiredScopes().filter((scope) => !have.has(scope))
}

/**
 * Starts the one-shot OAuth callback server on loopback only. Listening on all
 * interfaces would expose the callback to the local network while setup waits.
 */
export function startCallbackServer(
  state: string,
  port: number = CALLBACK_PORT,
): { server: Server; code: Promise<string> } {
  let server!: Server
  const code = new Promise<string>((resolve, reject) => {
    server = createServer((req, res) => {
      let url: URL
      try {
        url = new URL(req.url ?? '/', CALLBACK_URL)
      } catch {
        res.writeHead(400).end()
        return
      }
      if (url.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }

      const code = url.searchParams.get('code')
      const returnedState = url.searchParams.get('state')
      res.writeHead(200, { 'Content-Type': 'text/plain' })

      if (returnedState !== state) {
        res.end('State mismatch. Close this tab and run `x-mute setup` again.')
        finish(() => reject(new Error('OAuth state mismatch — possible CSRF. Setup aborted.')))
        return
      }
      if (!code) {
        res.end('No authorization code returned.')
        finish(() => reject(new Error('X did not return an authorization code.')))
        return
      }
      res.end('x-mute is authorized. You can close this tab.')
      finish(() => resolve(code))
    })

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `Timed out after ${AUTHORIZATION_TIMEOUT_MS / 60_000} minutes waiting for authorization. ` +
              'Run `x-mute setup` again and complete the flow in the browser.',
          ),
        ),
      )
    }, AUTHORIZATION_TIMEOUT_MS)

    let settled = false
    function finish(settle: () => void): void {
      // Guard re-entry: closing a server that never listened (EADDRINUSE)
      // emits another 'error', which would call finish again forever.
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (server.listening) server.close()
      settle()
    }

    server.on('error', (error) => finish(() => reject(error)))
    server.listen(port, CALLBACK_HOST)
  })
  return { server, code }
}

export async function runSetup(): Promise<void> {
  const clientId = process.env.X_CLIENT_ID
  if (!clientId) {
    throw new Error(
      'X_CLIENT_ID is not set.\n' +
        '  1. Create an app at https://developer.x.com\n' +
        '  2. Set User authentication to OAuth 2.0, type "Public client"\n' +
        `  3. Add this exact callback URL: ${CALLBACK_URL}\n` +
        '  4. Export X_CLIENT_ID with the app\'s Client ID',
    )
  }

  const api = new TwitterApi({ clientId })
  const { url, codeVerifier, state } = api.generateOAuth2AuthLink(CALLBACK_URL, {
    scope: requiredScopes(),
  })

  console.log(`Open this URL to authorize x-mute:\n\n${url}\n`)
  const code = await startCallbackServer(state).code

  const result = await api.loginWithOAuth2({ code, codeVerifier, redirectUri: CALLBACK_URL })
  const granted = result.scope
  const absent = missingScopes(granted)
  if (absent.length > 0) {
    throw new Error(
      `X did not grant these required scopes: ${absent.join(', ')}. ` +
        'Re-run setup and approve every permission.',
    )
  }

  const clock = systemClock
  let tokens: Tokens = {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken ?? '',
    expiresAt: new Date(clock.now().getTime() + result.expiresIn * 1000),
    scopes: granted,
  }

  // Nothing is persisted until the snapshot below succeeds. Saving tokens first
  // would leave a runnable install whose `protected_users` is empty or partial
  // after a network blip — and then `undo` could unmute people the operator
  // silenced by hand. With this ordering a failed setup simply leaves no
  // tokens, so `run` refuses to start and the operator just tries again.
  const client = createClient({
    tokens,
    clock,
    clientId,
    onTokensRefreshed: (next) => {
      tokens = next
    },
  })

  const existingMutes = await client.getMutedIds()
  const following = await client.getFollowingIds()

  const store = new Store(statePath(), clock)
  try {
    store.completeSetup(
      tokens,
      existingMutes,
      following,
      costOf('listRead', existingMutes.length + following.length),
    )

    console.log(
      `Setup complete. Protected ${existingMutes.length} pre-existing mutes and ` +
        `${following.length} followed accounts.`,
    )
  } finally {
    store.close()
  }
}
