import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { missingScopes, requiredScopes, startCallbackServer } from '../src/cli/setup.js'

describe('scopes', () => {
  it('requires offline.access so refresh works', () => {
    expect(requiredScopes()).toContain('offline.access')
  })

  it('requires mute.write and block.write', () => {
    expect(requiredScopes()).toEqual(expect.arrayContaining(['mute.write', 'block.write']))
  })

  it('reports nothing missing when all scopes are granted', () => {
    expect(missingScopes(requiredScopes())).toEqual([])
  })

  it('reports exactly which scopes are absent', () => {
    const granted = requiredScopes().filter((scope) => scope !== 'mute.write')
    expect(missingScopes(granted)).toEqual(['mute.write'])
  })

  it('reports every required scope missing when granted is empty', () => {
    expect(missingScopes([])).toEqual(requiredScopes())
  })
})

describe('OAuth callback server', () => {
  it('listens on loopback only, never on all interfaces', async () => {
    const { server, code } = startCallbackServer('expected-state', 0)
    await once(server, 'listening')
    const address = server.address() as AddressInfo
    expect(address.address).toBe('127.0.0.1')

    await fetch(`http://127.0.0.1:${address.port}/callback?code=abc&state=expected-state`)
    await expect(code).resolves.toBe('abc')
    expect(server.listening).toBe(false)
  })
})
