export function statePath(): string {
  return process.env.X_MUTE_DB ?? './state.db'
}

export function configPath(): string {
  return process.env.X_MUTE_RULES ?? './rules.yaml'
}
