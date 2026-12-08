#!/usr/bin/env node
import { runPoller } from './run.js'
import { review } from './review.js'
import { runSetup } from './setup.js'
import { showStatus } from './status.js'
import { undo } from './undo.js'

const USAGE = `x-mute — mute X users who reply with configured keywords

  x-mute setup              authorize with X and snapshot existing mutes and follows
  x-mute run [--live]       poll and act (dry-run unless --live)
  x-mute run --once         one cycle, then exit
  x-mute status             spend, actions, queue depth
  x-mute undo [n]           unmute the last n accounts x-mute muted (default 10)
  x-mute review             approve or reject the review queue
                           (gray-zone mutes and explicit blocks)
`

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2)

  switch (command) {
    case 'setup':
      await runSetup()
      break
    case 'run':
      await runPoller({ live: args.includes('--live'), once: args.includes('--once') })
      break
    case 'status':
      showStatus()
      break
    case 'undo': {
      const raw = args[0] ?? '10'
      const limit = Number(raw)
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`undo takes a positive whole number of actions, got "${raw}".`)
      }
      await undo(limit)
      break
    }
    case 'review':
      await review()
      break
    default:
      if (command) {
        console.error(USAGE)
        process.exitCode = 1
      } else {
        console.log(USAGE)
        process.exitCode = 0
      }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
