export interface ScoringWeights {
  /** Weight for a broad (default) phrase match — alone → review under default thresholds. */
  phraseMatch: number
  /** Weight for a sharp phrase match — alone → mute when >= thresholds.mute. */
  phraseMatchSharp: number
  authorDuplicate: number
  swarmDuplicate: number
  crossRod: number
  fastReply: number
}

export interface ScoringThresholds {
  mute: number
  review: number
}

type PhraseTier = 'sharp' | 'broad'

export interface SignalInput {
  phraseMatched: boolean
  phraseTier: PhraseTier
  authorDuplicate: boolean
  swarmDuplicate: boolean
  crossRod: boolean
  fastReply: boolean
}

type ScoreDecision = 'mute' | 'review' | 'ignore'

export interface ScoreResult {
  score: number
  decision: ScoreDecision
  breakdown: Record<string, number>
  phraseTier: PhraseTier | null
}

export function computeScore(
  signals: SignalInput,
  weights: ScoringWeights,
  thresholds: ScoringThresholds,
): ScoreResult {
  const breakdown: Record<string, number> = {}
  let phraseTier: PhraseTier | null = null

  if (signals.phraseMatched) {
    phraseTier = signals.phraseTier
    breakdown.phrase_match =
      signals.phraseTier === 'sharp' ? weights.phraseMatchSharp : weights.phraseMatch
  }
  if (signals.authorDuplicate) breakdown.author_duplicate = weights.authorDuplicate
  if (signals.swarmDuplicate) breakdown.swarm_duplicate = weights.swarmDuplicate
  if (signals.crossRod) breakdown.cross_rod = weights.crossRod
  if (signals.fastReply) breakdown.fast_reply = weights.fastReply

  const score = Object.values(breakdown).reduce((a, b) => a + b, 0)

  let decision: ScoreDecision = 'ignore'
  if (signals.phraseMatched) {
    if (score >= thresholds.mute) decision = 'mute'
    else if (score >= thresholds.review) decision = 'review'
    else decision = 'ignore'
  }

  return { score, decision, breakdown, phraseTier }
}
