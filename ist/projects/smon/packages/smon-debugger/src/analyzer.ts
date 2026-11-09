/**
 * Analyzer - Analyze collected logs for bug patterns
 */

import type { SessionEvent, SmonSnapshot } from './types.js'

export interface AnalysisResult {
  sessionId: string
  duration: string
  eventCount: number
  snapshotCount: number
  summary: {
    approvalRequests: number
    escalations: number
    errors: number
    stateChanges: number
    uniqueSessions: number
  }
  issues: Issue[]
  timeline: TimelineEntry[]
}

export interface Issue {
  severity: 'warning' | 'error'
  type: string
  description: string
  timestamp: string
  session?: string
  details?: Record<string, unknown>
}

export interface TimelineEntry {
  timestamp: string
  session: string
  event: string
  details?: string
}

export class Analyzer {
  /**
   * Analyze events and snapshots for issues
   */
  static analyze(
    events: SessionEvent[],
    snapshots: SmonSnapshot[],
    sessionId: string
  ): AnalysisResult {
    const issues: Issue[] = []
    const timeline: TimelineEntry[] = []

    // Count events by type
    let approvalRequests = 0
    let escalations = 0
    let errors = 0
    let stateChanges = 0
    const uniqueSessions = new Set<string>()

    // Track for pattern detection
    const approvalsBySession = new Map<string, { count: number; timestamps: string[] }>()

    for (const event of events) {
      uniqueSessions.add(event.session)

      // Build timeline
      timeline.push({
        timestamp: event.timestamp,
        session: event.session,
        event: event.type,
        details: this.formatEventDetails(event),
      })

      switch (event.type) {
        case 'approval':
          approvalRequests++
          // Track rapid approvals
          if (!approvalsBySession.has(event.session)) {
            approvalsBySession.set(event.session, { count: 0, timestamps: [] })
          }
          const tracker = approvalsBySession.get(event.session)!
          tracker.count++
          tracker.timestamps.push(event.timestamp)
          break

        case 'escalation':
          escalations++
          break

        case 'error':
          errors++
          issues.push({
            severity: 'error',
            type: 'error_event',
            description: `Error in session ${event.session}`,
            timestamp: event.timestamp,
            session: event.session,
            details: event.details,
          })
          break

        case 'status_change':
          stateChanges++
          break
      }
    }

    // Detect rapid-fire approval pattern
    for (const [session, tracker] of approvalsBySession) {
      if (tracker.count >= 3) {
        // Check if approvals were within 10 seconds of each other
        const timestamps = tracker.timestamps.map(t => new Date(t).getTime()).sort()
        for (let i = 1; i < timestamps.length; i++) {
          const diff = timestamps[i] - timestamps[i - 1]
          if (diff < 3000) {  // Less than 3 seconds apart
            issues.push({
              severity: 'warning',
              type: 'rapid_fire_approvals',
              description: `Rapid approval requests detected (${diff}ms apart)`,
              timestamp: tracker.timestamps[i],
              session,
              details: {
                interval: diff,
                totalApprovals: tracker.count,
              },
            })
          }
        }
      }
    }

    // Detect stuck waiting state from snapshots
    const waitingDurations = new Map<string, { start: string; duration: number }>()

    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1]
      const curr = snapshots[i]

      for (const [session, state] of Object.entries(curr.sessionStates)) {
        const prevState = prev.sessionStates[session]

        if (state.state === 'waiting') {
          if (prevState?.state === 'waiting') {
            // Still waiting
            const existing = waitingDurations.get(session)
            if (existing) {
              const duration = new Date(curr.timestamp).getTime() - new Date(existing.start).getTime()
              existing.duration = duration

              // Check if stuck too long (> 60 seconds)
              if (duration > 60000) {
                const existingIssue = issues.find(
                  i => i.type === 'stuck_waiting' && i.session === session
                )
                if (!existingIssue) {
                  issues.push({
                    severity: 'warning',
                    type: 'stuck_waiting',
                    description: `Session stuck in waiting state for ${Math.round(duration / 1000)}s`,
                    timestamp: curr.timestamp,
                    session,
                    details: { durationMs: duration },
                  })
                }
              }
            } else {
              waitingDurations.set(session, { start: prev.timestamp, duration: 0 })
            }
          } else {
            // Just started waiting
            waitingDurations.set(session, { start: curr.timestamp, duration: 0 })
          }
        } else {
          // No longer waiting
          waitingDurations.delete(session)
        }
      }
    }

    // Calculate duration
    let duration = '0s'
    if (events.length >= 2) {
      const start = new Date(events[0].timestamp).getTime()
      const end = new Date(events[events.length - 1].timestamp).getTime()
      const durationMs = end - start
      duration = this.formatDuration(durationMs)
    }

    return {
      sessionId,
      duration,
      eventCount: events.length,
      snapshotCount: snapshots.length,
      summary: {
        approvalRequests,
        escalations,
        errors,
        stateChanges,
        uniqueSessions: uniqueSessions.size,
      },
      issues: issues.sort((a, b) => {
        // Sort by severity (error first), then timestamp
        if (a.severity !== b.severity) {
          return a.severity === 'error' ? -1 : 1
        }
        return a.timestamp.localeCompare(b.timestamp)
      }),
      timeline: timeline.slice(-50),  // Last 50 entries
    }
  }

  private static formatEventDetails(event: SessionEvent): string {
    if (event.type === 'status_change') {
      const prev = event.details.previousState ?? 'none'
      const next = event.details.newState
      return `${prev} → ${next}`
    }
    return ''
  }

  private static formatDuration(ms: number): string {
    const seconds = Math.floor(ms / 1000)
    const minutes = Math.floor(seconds / 60)
    const hours = Math.floor(minutes / 60)

    if (hours > 0) {
      return `${hours}h ${minutes % 60}m`
    }
    if (minutes > 0) {
      return `${minutes}m ${seconds % 60}s`
    }
    return `${seconds}s`
  }
}
