import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config/load.js'

function writeConfig(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-mute-'))
  const path = join(dir, 'rules.yaml')
  writeFileSync(path, body)
  return path
}

const VALID = `
watched:
  - username: exampleaccount
    keywords: ["reset"]
    action: mute
pollIntervalSeconds:
  min: 120
  max: 3600
limits:
  maxActionsPerCycle: 25
  maxActionsPerHour: 100
  maxSpendUsdPerDay: 5.0
`

describe('loadConfig', () => {
  it('parses a valid config', () => {
    const config = loadConfig(writeConfig(VALID))
    expect(config.watched[0]?.username).toBe('exampleaccount')
    expect(config.watched[0]?.keywords).toEqual(['reset'])
    expect(config.limits.maxSpendUsdPerDay).toBe(5.0)
  })

  // `@` is a reserved character in YAML, so a leading-@ handle must be quoted
  // in the file. Users paste handles as @name, so the schema still strips it.
  it('strips a leading @ from quoted usernames', () => {
    const config = loadConfig(writeConfig(VALID.replace('exampleaccount', '"@exampleaccount"')))
    expect(config.watched[0]?.username).toBe('exampleaccount')
  })

  it('rejects an empty keyword list', () => {
    const body = VALID.replace('["reset"]', '[]')
    expect(() => loadConfig(writeConfig(body))).toThrow(/keywords/)
  })

  it('rejects min interval greater than max', () => {
    const body = VALID.replace('min: 120', 'min: 9999')
    expect(() => loadConfig(writeConfig(body))).toThrow(/min.*max/i)
  })

  it('rejects duplicate watched usernames', () => {
    const body = VALID.replace(
      '  - username: exampleaccount\n    keywords: ["reset"]\n    action: mute',
      '  - username: exampleaccount\n    keywords: ["reset"]\n    action: mute\n  - username: ExampleAccount\n    keywords: ["ban"]\n    action: mute',
    )
    expect(() => loadConfig(writeConfig(body))).toThrow(/duplicate/i)
  })

  it('rejects a missing file with a clear message', () => {
    expect(() => loadConfig('/nonexistent/rules.yaml')).toThrow(/rules\.yaml/)
  })
})

  it('defaults exclude to an empty array', () => {
    const config = loadConfig(writeConfig(VALID))
    expect(config.watched[0]?.exclude).toEqual([])
  })

  it('parses an exclude phrase list', () => {
    const body = VALID.replace(
      '    keywords: ["reset"]\n    action: mute',
      '    keywords: ["reset"]\n    exclude: ["my reset", "banked"]\n    action: mute',
    )
    const config = loadConfig(writeConfig(body))
    expect(config.watched[0]?.exclude).toEqual(['my reset', 'banked'])
  })

  it('defaults scoring.enabled to false', () => {
    const config = loadConfig(writeConfig(VALID))
    expect(config.scoring.enabled).toBe(false)
    expect(config.scoring.thresholds.mute).toBe(3)
  })

  it('rejects sharp phrases not in keywords', () => {
    const body = VALID.replace(
      '    keywords: ["reset"]\n    action: mute',
      '    keywords: ["reset"]\n    sharp: ["codex reset"]\n    action: mute',
    )
    expect(() => loadConfig(writeConfig(body))).toThrow(/sharp phrase/)
  })

  it('accepts sharp as a subset of keywords', () => {
    const body = VALID.replace(
      '    keywords: ["reset"]\n    action: mute',
      '    keywords: ["reset", "reset pls"]\n    sharp: ["reset pls"]\n    action: mute',
    )
    const config = loadConfig(writeConfig(body))
    expect(config.watched[0]?.sharp).toEqual(['reset pls'])
  })

