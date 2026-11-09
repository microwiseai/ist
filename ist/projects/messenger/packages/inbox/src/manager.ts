/**
 * @ist/messenger-inbox - Inbox Manager
 *
 * Migrated from session-messenger/InboxManager.ts
 * Stores and retrieves queued messages.
 */

import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { randomBytes } from 'crypto'
import { InboxMessage } from './types'

/**
 * `os.homedir()`, not `process.env.HOME || ''`: Windows desktop has no HOME, and '' put the inbox
 * under the CURRENT folder (capability matrix M11). homedir() is $HOME on POSIX (unchanged) and
 * USERPROFILE on Windows.
 */
export const DEFAULT_INBOX_DIR = join(homedir(), '.ist', 'messenger', 'inbox')

export class InboxManager {
  private baseDir: string

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? DEFAULT_INBOX_DIR
    this.ensureBaseDir()
  }

  private ensureBaseDir(): void {
    if (!existsSync(this.baseDir)) {
      mkdirSync(this.baseDir, { recursive: true })
    }
  }

  private getSessionDir(session: string): string {
    return join(this.baseDir, session)
  }

  private ensureSessionDir(session: string): void {
    const dir = this.getSessionDir(session)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
  }

  private generateId(): string {
    return `msg_${Date.now()}_${randomBytes(4).toString('hex')}`
  }

  /**
   * Queue a message to recipient's inbox
   */
  queue(toSession: string, fromSession: string, content: string): InboxMessage {
    this.ensureSessionDir(toSession)

    const message: InboxMessage = {
      id: this.generateId(),
      from: fromSession,
      to: toSession,
      content,
      timestamp: Date.now(),
    }

    const filePath = join(this.getSessionDir(toSession), `${message.id}.json`)
    writeFileSync(filePath, JSON.stringify(message, null, 2))

    return message
  }

  /**
   * Get all messages for a session (oldest first)
   */
  list(session: string): InboxMessage[] {
    const dir = this.getSessionDir(session)
    if (!existsSync(dir)) {
      return []
    }

    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()

    return files.map((file) => {
      const content = readFileSync(join(dir, file), 'utf-8')
      return JSON.parse(content) as InboxMessage
    })
  }

  /**
   * Get message count
   */
  count(session: string): number {
    const dir = this.getSessionDir(session)
    if (!existsSync(dir)) {
      return 0
    }
    return readdirSync(dir).filter((f) => f.endsWith('.json')).length
  }

  /**
   * Get oldest message (peek)
   */
  peek(session: string): InboxMessage | null {
    const messages = this.list(session)
    return messages.length > 0 ? messages[0] : null
  }

  /**
   * Remove a message
   */
  remove(session: string, messageId: string): boolean {
    const filePath = join(this.getSessionDir(session), `${messageId}.json`)
    if (existsSync(filePath)) {
      unlinkSync(filePath)
      return true
    }
    return false
  }

  /**
   * Pop oldest message (get and remove)
   */
  pop(session: string): InboxMessage | null {
    const message = this.peek(session)
    if (message) {
      this.remove(session, message.id)
    }
    return message
  }

  /**
   * Clear all messages for a session
   */
  clear(session: string): number {
    const dir = this.getSessionDir(session)
    if (!existsSync(dir)) {
      return 0
    }

    const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    for (const file of files) {
      unlinkSync(join(dir, file))
    }
    return files.length
  }

  /**
   * List all sessions with inbox messages
   */
  listSessions(): string[] {
    if (!existsSync(this.baseDir)) {
      return []
    }

    return readdirSync(this.baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((session) => this.count(session) > 0)
  }
}
