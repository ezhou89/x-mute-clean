const PRICES = {
  postRead: 0.005,
  listRead: 0.001,
  ownRead: 0.001,
  interactionWrite: 0.015,
} as const

export type CostKind = keyof typeof PRICES

export function costOf(kind: CostKind, count: number): number {
  return PRICES[kind] * count
}
