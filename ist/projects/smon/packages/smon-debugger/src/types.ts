/**
 * Types for smon-debugger
 */

export interface SmonInstance {
  pid: number
  sessions: string[]
  notifySession: string
  interval: number
  uptime: string
}

export interface SessionEvent {
  timestamp: string
  type: 'status_change' | 'approval' | 'rejection' | 'escalation' | 'error' | 'idle' | 'stopped'
  session: string
  smonPid: number
  details: Record<string, unknown>
}

export interface SmonSnapshot {
  timestamp: string
  instances: SmonInstance[]
  sessionStates: Record<string, {
    state: string
  }>
}

export interface DebugLog {
  startedAt: string
  events: SessionEvent[]
  snapshots: SmonSnapshot[]
}
