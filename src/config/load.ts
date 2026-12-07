import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { type Config, configSchema } from './schema.js'

export function loadConfig(path: string): Config {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`Could not read config at ${path}. Copy rules.example.yaml to rules.yaml.`)
  }

  // js-yaml v4's `load` is already safe (the old `safeLoad` became the default),
  // but rules.yaml holds only strings, numbers, and arrays — JSON_SCHEMA rejects
  // every custom tag outright rather than relying on the default being safe.
  const parsed = configSchema.safeParse(yaml.load(raw, { schema: yaml.JSON_SCHEMA }))
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid config at ${path}:\n${details}`)
  }
  return parsed.data
}
