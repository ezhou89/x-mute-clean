import { z } from 'zod'
import {
  DEFAULT_FAST_REPLY_SECONDS,
  DEFAULT_NOT_SPAM_COOLDOWN_DAYS,
  DEFAULT_SCORING_THRESHOLDS,
  DEFAULT_SCORING_WEIGHTS,
  DEFAULT_SIGNAL_RETENTION_DAYS,
  DEFAULT_SWARM_MIN_AUTHORS,
} from '../scoring/defaults.js'

export type Action = 'mute' | 'block'

const usernameSchema = z
  .string()
  .transform((value) => value.replace(/^@/, ''))
  .refine((value) => /^[A-Za-z0-9_]{1,15}$/.test(value), {
    error: 'username must be 1-15 characters of letters, digits, or underscore',
  })

const phraseList = z.array(z.string().min(1))

const scoringSchema = z
  .object({
    /** Off by default so existing installs keep phrase→auto-mute behavior. */
    enabled: z.boolean().default(false),
    weights: z
      .object({
        phraseMatch: z.number().nonnegative().default(DEFAULT_SCORING_WEIGHTS.phraseMatch),
        phraseMatchSharp: z
          .number()
          .nonnegative()
          .default(DEFAULT_SCORING_WEIGHTS.phraseMatchSharp),
        authorDuplicate: z.number().nonnegative().default(DEFAULT_SCORING_WEIGHTS.authorDuplicate),
        swarmDuplicate: z.number().nonnegative().default(DEFAULT_SCORING_WEIGHTS.swarmDuplicate),
        crossRod: z.number().nonnegative().default(DEFAULT_SCORING_WEIGHTS.crossRod),
        fastReply: z.number().nonnegative().default(DEFAULT_SCORING_WEIGHTS.fastReply),
      })
      .default(DEFAULT_SCORING_WEIGHTS),
    thresholds: z
      .object({
        mute: z.number().nonnegative().default(DEFAULT_SCORING_THRESHOLDS.mute),
        review: z.number().nonnegative().default(DEFAULT_SCORING_THRESHOLDS.review),
      })
      .default(DEFAULT_SCORING_THRESHOLDS)
      .superRefine((t, ctx) => {
        if (t.review > t.mute) {
          ctx.addIssue({
            code: 'custom',
            message: 'scoring.thresholds.review must be <= scoring.thresholds.mute',
          })
        }
      }),
    fastReplySeconds: z.number().positive().default(DEFAULT_FAST_REPLY_SECONDS),
    swarmMinAuthors: z.number().int().positive().default(DEFAULT_SWARM_MIN_AUTHORS),
    signalRetentionDays: z.number().int().positive().default(DEFAULT_SIGNAL_RETENTION_DAYS),
    notSpamCooldownDays: z.number().int().positive().default(DEFAULT_NOT_SPAM_COOLDOWN_DAYS),
  })
  .default({
    enabled: false,
    weights: DEFAULT_SCORING_WEIGHTS,
    thresholds: DEFAULT_SCORING_THRESHOLDS,
    fastReplySeconds: DEFAULT_FAST_REPLY_SECONDS,
    swarmMinAuthors: DEFAULT_SWARM_MIN_AUTHORS,
    signalRetentionDays: DEFAULT_SIGNAL_RETENTION_DAYS,
    notSpamCooldownDays: DEFAULT_NOT_SPAM_COOLDOWN_DAYS,
  })

export const configSchema = z
  .object({
    watched: z
      .array(
        z.object({
          username: usernameSchema,
          keywords: phraseList.min(1, 'keywords must not be empty'),
          exclude: phraseList.default([]),
          // Optional subset of keywords: sharp phrases auto-mute on match alone
          // when scoring is enabled (weight = phraseMatchSharp). Others are broad.
          sharp: phraseList.default([]),
          action: z.enum(['mute', 'block']),
        }),
      )
      .min(1, 'watched must contain at least one account'),
    pollIntervalSeconds: z.object({
      min: z.number().int().positive(),
      max: z.number().int().positive(),
    }),
    limits: z.object({
      maxActionsPerCycle: z.number().int().positive(),
      maxActionsPerHour: z.number().int().positive(),
      maxSpendUsdPerDay: z.number().positive(),
    }),
    scoring: scoringSchema,
  })
  .superRefine((config, ctx) => {
    if (config.pollIntervalSeconds.min > config.pollIntervalSeconds.max) {
      ctx.addIssue({
        code: 'custom',
        message: 'pollIntervalSeconds.min must not exceed pollIntervalSeconds.max',
      })
    }
    const seen = new Set<string>()
    for (const entry of config.watched) {
      const key = entry.username.toLowerCase()
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate watched username: ${entry.username}`,
        })
      }
      seen.add(key)
      const keywordSet = new Set(entry.keywords)
      for (const phrase of entry.sharp) {
        if (!keywordSet.has(phrase)) {
          ctx.addIssue({
            code: 'custom',
            message: `sharp phrase "${phrase}" must also appear in keywords for @${entry.username}`,
          })
        }
      }
    }
  })

export type Config = z.infer<typeof configSchema>
export type WatchedAccountRule = Config['watched'][number]
