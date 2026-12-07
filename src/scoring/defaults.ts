import type { ScoringThresholds, ScoringWeights } from './score.js'

/**
 * Conservative defaults: broad phrase alone → review; sharp phrase alone → mute
 * (phraseMatchSharp equals mute threshold).
 */
export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
  phraseMatch: 1,
  phraseMatchSharp: 3,
  authorDuplicate: 2,
  swarmDuplicate: 2,
  crossRod: 2,
  fastReply: 1,
}

export const DEFAULT_SCORING_THRESHOLDS: ScoringThresholds = {
  mute: 3,
  review: 1,
}

export const DEFAULT_FAST_REPLY_SECONDS = 30
export const DEFAULT_SWARM_MIN_AUTHORS = 3
export const DEFAULT_SIGNAL_RETENTION_DAYS = 14
export const DEFAULT_NOT_SPAM_COOLDOWN_DAYS = 30
