/**
 * Logger - Saves events and snapshots to JSONL files
 */

import { appendFileSync, mkdirSync, existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { SessionEvent, SmonSnapshot } from './types.js'

export interface LoggerOptions {
  logDir?: string
  eventFile?: string
  snapshotFile?: string
  rotateSize?: number  // Max file size in bytes before rotation
}

const DEFAULT_LOG_DIR = join(homedir(), '.ist', 'smon-debug')

export class Logger {
  private logDir: string
  private eventFile: string
  private snapshotFile: string
  private sessionId: string

  constructor(options: LoggerOptions = {}) {
    this.sessionId = new Date().toISOString().replace(/[:.]/g, '-')
    this.logDir = options.logDir ?? DEFAULT_LOG_DIR

    // Ensure log directory exists
    if (!existsSync(this.logDir)) {
      mkdirSync(this.logDir, { recursive: true })
    }

    this.eventFile = join(this.logDir, `events-${this.sessionId}.jsonl`)
    this.snapshotFile = join(this.logDir, `snapshots-${this.sessionId}.jsonl`)
  }

  logEvent(event: SessionEvent): void {
    const line = JSON.stringify(event) + '\n'
    appendFileSync(this.eventFile, line)
  }

  logSnapshot(snapshot: SmonSnapshot): void {
    const line = JSON.stringify(snapshot) + '\n'
    appendFileSync(this.snapshotFile, line)
  }

  getEventFile(): string {
    return this.eventFile
  }

  getSnapshotFile(): string {
    return this.snapshotFile
  }

  getLogDir(): string {
    return this.logDir
  }

  /**
   * List all debug sessions
   */
  static listSessions(logDir = DEFAULT_LOG_DIR): Array<{
    sessionId: string
    eventFile: string
    snapshotFile: string
    eventCount: number
    snapshotCount: number
  }> {
    if (!existsSync(logDir)) {
      return []
    }

    const files = readdirSync(logDir)
    const eventFiles = files.filter(f => f.startsWith('events-') && f.endsWith('.jsonl'))

    return eventFiles.map(ef => {
      const sessionId = ef.replace('events-', '').replace('.jsonl', '')
      const eventFile = join(logDir, ef)
      const snapshotFile = join(logDir, `snapshots-${sessionId}.jsonl`)

      let eventCount = 0
      let snapshotCount = 0

      try {
        eventCount = readFileSync(eventFile, 'utf-8').split('\n').filter(Boolean).length
      } catch {}

      try {
        if (existsSync(snapshotFile)) {
          snapshotCount = readFileSync(snapshotFile, 'utf-8').split('\n').filter(Boolean).length
        }
      } catch {}

      return { sessionId, eventFile, snapshotFile, eventCount, snapshotCount }
    }).sort((a, b) => b.sessionId.localeCompare(a.sessionId))
  }

  /**
   * Read events from a session
   */
  static readEvents(sessionId: string, logDir = DEFAULT_LOG_DIR): SessionEvent[] {
    const eventFile = join(logDir, `events-${sessionId}.jsonl`)
    if (!existsSync(eventFile)) {
      return []
    }

    return readFileSync(eventFile, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as SessionEvent)
  }

  /**
   * Read snapshots from a session
   */
  static readSnapshots(sessionId: string, logDir = DEFAULT_LOG_DIR): SmonSnapshot[] {
    const snapshotFile = join(logDir, `snapshots-${sessionId}.jsonl`)
    if (!existsSync(snapshotFile)) {
      return []
    }

    return readFileSync(snapshotFile, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as SmonSnapshot)
  }
}
