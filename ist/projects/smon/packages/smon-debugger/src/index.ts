#!/usr/bin/env node
/**
 * smon-debugger CLI
 *
 * Commands:
 *   start  - Start collecting smon events and snapshots
 *   stop   - Stop collecting (via signal)
 *   list   - List debug sessions
 *   show   - Show analysis of a session
 *   tail   - Tail events in real-time
 */

import { Command } from 'commander'
import { Collector } from './collector.js'
import { Logger } from './logger.js'
import { Analyzer } from './analyzer.js'

const program = new Command()

program
  .name('smon-debug')
  .description('Smon monitoring and debugging tool')
  .version('0.1.0')

program
  .command('start')
  .description('Start collecting smon events and snapshots')
  .option('-i, --interval <ms>', 'Collection interval in ms', '5000')
  .option('-v, --verbose', 'Verbose output')
  .action(async (options) => {
    const logger = new Logger()
    let eventCount = 0
    let snapshotCount = 0

    console.log('Starting smon-debugger...')
    console.log(`  Events: ${logger.getEventFile()}`)
    console.log(`  Snapshots: ${logger.getSnapshotFile()}`)
    console.log('')

    const collector = new Collector({
      interval: parseInt(options.interval),
      onEvent: (event) => {
        eventCount++
        logger.logEvent(event)
        if (options.verbose) {
          console.log(`[${event.timestamp}] ${event.session}: ${event.type}`)
        }
      },
      onSnapshot: (snapshot) => {
        snapshotCount++
        logger.logSnapshot(snapshot)
      },
      onLog: (msg) => {
        if (options.verbose) {
          console.log(`[DEBUG] ${msg}`)
        }
      },
    })

    // Handle graceful shutdown
    const shutdown = () => {
      console.log('\nStopping collector...')
      collector.stop()
      console.log(`\nCollected:`)
      console.log(`  Events: ${eventCount}`)
      console.log(`  Snapshots: ${snapshotCount}`)
      console.log(`\nFiles:`)
      console.log(`  ${logger.getEventFile()}`)
      console.log(`  ${logger.getSnapshotFile()}`)
      process.exit(0)
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    await collector.start()

    // Status update every 30 seconds
    setInterval(() => {
      console.log(`[Status] Events: ${eventCount}, Snapshots: ${snapshotCount}`)
    }, 30000)

    console.log('Collecting... (Ctrl+C to stop)')
  })

program
  .command('list')
  .description('List debug sessions')
  .action(() => {
    const sessions = Logger.listSessions()

    if (sessions.length === 0) {
      console.log('No debug sessions found.')
      console.log('Run `smon-debug start` to begin collecting.')
      return
    }

    console.log('=== Debug Sessions ===\n')

    for (const session of sessions) {
      console.log(`Session: ${session.sessionId}`)
      console.log(`  Events: ${session.eventCount}`)
      console.log(`  Snapshots: ${session.snapshotCount}`)
      console.log('')
    }
  })

program
  .command('show [sessionId]')
  .description('Show analysis of a debug session')
  .option('--timeline', 'Show event timeline')
  .option('--json', 'Output as JSON')
  .action((sessionId, options) => {
    const sessions = Logger.listSessions()

    if (sessions.length === 0) {
      console.log('No debug sessions found.')
      return
    }

    // Use latest session if not specified
    const targetSession = sessionId ?? sessions[0].sessionId

    const events = Logger.readEvents(targetSession)
    const snapshots = Logger.readSnapshots(targetSession)

    if (events.length === 0 && snapshots.length === 0) {
      console.log(`Session ${targetSession} not found.`)
      return
    }

    const analysis = Analyzer.analyze(events, snapshots, targetSession)

    if (options.json) {
      console.log(JSON.stringify(analysis, null, 2))
      return
    }

    console.log(`=== Analysis: ${targetSession} ===\n`)
    console.log(`Duration: ${analysis.duration}`)
    console.log(`Events: ${analysis.eventCount}`)
    console.log(`Snapshots: ${analysis.snapshotCount}`)
    console.log('')

    console.log('Summary:')
    console.log(`  Approval requests: ${analysis.summary.approvalRequests}`)
    console.log(`  Escalations: ${analysis.summary.escalations}`)
    console.log(`  Errors: ${analysis.summary.errors}`)
    console.log(`  State changes: ${analysis.summary.stateChanges}`)
    console.log(`  Unique sessions: ${analysis.summary.uniqueSessions}`)
    console.log('')

    if (analysis.issues.length > 0) {
      console.log('Issues Detected:')
      for (const issue of analysis.issues) {
        const icon = issue.severity === 'error' ? '❌' : '⚠️'
        console.log(`  ${icon} [${issue.type}] ${issue.description}`)
        if (issue.session) {
          console.log(`     Session: ${issue.session}`)
        }
      }
      console.log('')
    } else {
      console.log('No issues detected.\n')
    }

    if (options.timeline) {
      console.log('Recent Timeline:')
      for (const entry of analysis.timeline.slice(-20)) {
        const time = entry.timestamp.split('T')[1].split('.')[0]
        console.log(`  [${time}] ${entry.session}: ${entry.event} ${entry.details ?? ''}`)
      }
    }
  })

program
  .command('tail')
  .description('Tail events in real-time')
  .option('-s, --session <name>', 'Filter by session name')
  .action(async (options) => {
    console.log('Tailing smon events... (Ctrl+C to stop)\n')

    const collector = new Collector({
      interval: 2000,
      onEvent: (event) => {
        if (options.session && !event.session.includes(options.session)) {
          return
        }

        const time = event.timestamp.split('T')[1].split('.')[0]
        const details = event.details.newState
          ? `${event.details.previousState ?? 'none'} → ${event.details.newState}`
          : ''
        console.log(`[${time}] ${event.session}: ${event.type} ${details}`)
      },
      onSnapshot: () => {},
      onLog: () => {},
    })

    process.on('SIGINT', () => {
      collector.stop()
      process.exit(0)
    })

    await collector.start()
  })

// Only parse when running as CLI
if (process.argv[1]?.endsWith('smon-debug') || process.argv[1]?.includes('smon-debugger')) {
  program.parse()
}

// Export for programmatic use
export { Collector, type CollectorOptions } from './collector.js'
export { Logger, type LoggerOptions } from './logger.js'
export { Analyzer, type AnalysisResult, type Issue, type TimelineEntry } from './analyzer.js'
export type { SessionEvent, SmonSnapshot, SmonInstance } from './types.js'
