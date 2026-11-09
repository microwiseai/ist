import * as fs from 'fs'
import { exec } from 'child_process'
import { promisify } from 'util'
import { randomUUID } from 'crypto'
import { AppConfig, SessionMetadata, ActiveSession } from './types'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import { getBackend } from './terminal-backend-bridge'

const execAsync = promisify(exec)

// Default registry for backward compatibility
const defaultRegistry = new FileSystemRegistry()

/**
 * Get app directory path
 */
export function getAppDir(): string {
  return defaultRegistry.getAppDir()
}

/**
 * Get logs directory path
 */
export function getLogsDir(): string {
  return defaultRegistry.getLogsDir()
}

/**
 * Get sessions directory path
 */
export function getSessionsDir(): string {
  return defaultRegistry.getSessionsDir()
}

/**
 * Get config file path
 */
export function getConfigPath(): string {
  return defaultRegistry.getConfigPath()
}

/**
 * Initialize app directory structure
 */
export function initAppDir(): void {
  defaultRegistry.initAppDir()
}

/**
 * Load app config
 */
export function loadConfig(): AppConfig {
  return defaultRegistry.loadConfig()
}

/**
 * Save app config
 */
export function saveConfig(config: AppConfig): void {
  defaultRegistry.saveConfig(config)
}

/**
 * Load session metadata
 */
export function loadMetadata(logDir: string): SessionMetadata | null {
  return defaultRegistry.loadMetadata(logDir)
}

/**
 * Save session metadata
 */
export function saveMetadata(logDir: string, metadata: SessionMetadata): void {
  defaultRegistry.saveMetadata(logDir, metadata)
}

/**
 * Load active session info
 */
export function loadActiveSession(name: string): ActiveSession | null {
  return defaultRegistry.loadActiveSession(name)
}

/**
 * Save active session info
 */
export function saveActiveSession(name: string, session: ActiveSession): void {
  defaultRegistry.saveActiveSession(name, session)
}

/**
 * Remove active session info and cleanup background processor
 */
export function removeActiveSession(name: string): void {
  defaultRegistry.removeActiveSession(name)
}

/**
 * Check if tmux session exists
 */
export async function tmuxSessionExists(sessionName: string): Promise<boolean> {
  // M3b: delegate to @ist/terminal-backend (Linux TmuxBackend / win32 ConPtyBackend).
  // With LOGGABLE_TMUX_OPTIONS the Linux backend emits the byte-identical command
  //   `tmux has-session -t =${sessionName} 2>/dev/null`
  // The exact-match "=" anchor prevents prefix-match false positives (a live child session
  // ist--foo-w1 must NOT satisfy has-session for a dead parent ist--foo).
  const backend = await getBackend()
  return backend.hasSession({ session: sessionName })
}

/**
 * Create timestamp for directory name
 */
export function createTimestamp(): string {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  const hour = String(now.getHours()).padStart(2, '0')
  const minute = String(now.getMinutes()).padStart(2, '0')
  const second = String(now.getSeconds()).padStart(2, '0')
  return `${year}-${month}-${day}_${hour}-${minute}-${second}`
}

/**
 * Get ISO timestamp
 */
export function getISOTimestamp(): string {
  return new Date().toISOString()
}

/**
 * Format duration in seconds to human readable
 */
export function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)

  if (hours > 0) {
    return `${hours}h ${minutes}m`
  }
  return `${minutes}m`
}

/**
 * Get file size
 */
export function getFileSize(filePath: string): number {
  try {
    const stats = fs.statSync(filePath)
    return stats.size
  } catch {
    return 0
  }
}

/**
 * Generate random session name
 */
export function generateSessionName(): string {
  const adjectives = [
    'happy', 'brave', 'clever', 'gentle', 'bright',
    'swift', 'calm', 'wise', 'kind', 'bold',
    'quiet', 'fierce', 'noble', 'wild', 'free',
    'silver', 'golden', 'crystal', 'cosmic', 'mystic'
  ]

  const nouns = [
    'panda', 'eagle', 'tiger', 'dolphin', 'fox',
    'wolf', 'hawk', 'bear', 'lion', 'owl',
    'raven', 'dragon', 'phoenix', 'unicorn', 'falcon',
    'panther', 'jaguar', 'lynx', 'otter', 'seal'
  ]

  const adjective = adjectives[Math.floor(Math.random() * adjectives.length)]
  const noun = nouns[Math.floor(Math.random() * nouns.length)]

  return `${adjective}-${noun}`
}

/**
 * Generate UUID for Claude Code session ID
 */
export function generateClaudeSessionId(): string {
  return randomUUID()
}
