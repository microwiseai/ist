/**
 * Configuration Management
 *
 * Environment-based configuration for detection agent.
 * Uses @ist/connection-config as SSOT for default URLs.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  getDetectionServer as getConfigDetectionServer,
  getDetectionServers as getConfigDetectionServers,
  getStatsServer as getConfigStatsServer,
  getDashboardUrl as getConfigDashboardUrl,
  getAuthServer as getConfigAuthServer,
  getLoggedInUserId,
  getToken,
  CREDENTIALS_FILE,
} from '@ist/connection-config'

// Re-export from connection-config (SSOT)
export { getLoggedInUserId, getToken, CREDENTIALS_FILE }

/**
 * Dashboard/auth targets (SSOT: @ist/connection-config). These are the LOGIN-GATE
 * anchor: the 3-mode login decision keys off the dashboard/auth host, NOT the
 * capture-server host. DASHBOARD_URL / AUTH_SERVER env overrides are honoured by
 * connection-config's config-loader, so no extra env handling is needed here.
 */
export function getDashboardUrl(): string {
  return getConfigDashboardUrl()
}
export function getAuthServer(): string {
  return getConfigAuthServer()
}
export const SESSIONS_DIR = path.join(os.homedir(), '.ist', 'sessions')
export const LOGS_DIR = path.join(os.homedir(), '.ist', 'logs')
/** Per-session state files (isesh state), e.g. { "manager": "<mgr-session>" }. */
export const STATE_SESSIONS_DIR = path.join(os.homedir(), '.ist', 'state', 'sessions')
/** @deprecated Use getPidFile() instead */
export const PID_FILE = path.join(os.homedir(), '.ist', 'detection-agent.pid')

/**
 * Get PID file path for a given instance name.
 * Default (no instance): detection-agent.pid
 * With instance: detection-agent-{instance}.pid
 */
export function getPidFile(instance?: string): string {
  const filename = instance
    ? `detection-agent-${instance}.pid`
    : 'detection-agent.pid'
  return path.join(os.homedir(), '.ist', filename)
}

/**
 * Get detection server URL from environment
 * Priority: env vars > connection-config (SSOT)
 */
export function getDetectionServer(): string {
  // Priority: explicit URL > dev/prod specific > connection-config
  if (process.env.DETECTION_SERVER_URL) {
    return process.env.DETECTION_SERVER_URL
  }
  if (process.env.NODE_ENV === 'development' && process.env.DETECTION_SERVER_DEV_URL) {
    return process.env.DETECTION_SERVER_DEV_URL
  }
  if (process.env.NODE_ENV === 'production' && process.env.DETECTION_SERVER_PROD_URL) {
    return process.env.DETECTION_SERVER_PROD_URL
  }
  // Legacy env var support
  if (process.env.DETECTION_SERVER) {
    return process.env.DETECTION_SERVER
  }
  // Use connection-config as SSOT for default
  return getConfigDetectionServer()
}

/**
 * Get detection server URLs (primary + mirrors).
 * Priority: DETECTION_SERVERS env var > connection-config getDetectionServers()
 */
export function getDetectionServers(): string[] {
  // DETECTION_SERVERS env override (comma-separated)
  if (process.env.DETECTION_SERVERS) {
    const urls = process.env.DETECTION_SERVERS.split(',').map(s => s.trim()).filter(Boolean)
    if (urls.length > 0) return urls
  }
  // Delegate to connection-config (reads mirrors from ~/.ist/config.json)
  return getConfigDetectionServers()
}

/**
 * Get stats server URL from environment
 * Priority: env vars > connection-config (SSOT)
 */
export function getStatsServer(): string {
  if (process.env.STATS_SERVER_URL) {
    return process.env.STATS_SERVER_URL
  }
  if (process.env.STATS_SERVER) {
    return process.env.STATS_SERVER
  }
  // Use connection-config as SSOT for default
  return getConfigStatsServer()
}

/**
 * Get machine ID for multi-tenancy isolation
 */
export function getMachineId(): string {
  try {
    const machineId = fs.readFileSync('/etc/machine-id', 'utf-8').trim()
    if (machineId) return machineId
  } catch { /* Not available */ }
  return os.hostname()
}

// getLoggedInUserId is now imported from @ist/connection-config (SSOT)

/**
 * Read profile from metadata.json (logs dir)
 * Falls back to session JSON file (sessions dir) for backwards compatibility
 */
export function getSessionProfile(sessionName: string): string | undefined {
  try {
    const displayName = sessionName.replace(/^ist--/, '')

    // Primary: Read from metadata.json (profile_name field)
    const metadataPath = path.join(LOGS_DIR, displayName, 'metadata.json')
    if (fs.existsSync(metadataPath)) {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'))
      if (metadata.profile_name) return metadata.profile_name
    }

    // Fallback: Read from sessions/{name}.json (profile field)
    const sessionPath = path.join(SESSIONS_DIR, `${displayName}.json`)
    if (fs.existsSync(sessionPath)) {
      const data = JSON.parse(fs.readFileSync(sessionPath, 'utf-8'))
      if (data.profile) return data.profile
    }

    return undefined
  } catch {
    return undefined
  }
}

/**
 * Read the manager (parent) session name for a worker session, if any.
 *
 * Source: ~/.ist/state/sessions/<name>.json `.manager` (written by isesh when a
 * worker is created with `--state manager=<mgr>`). This is the AUTHORITATIVE
 * manager↔worker relationship (session-name prefixes are NOT reliable). Returns
 * undefined for manager/standalone sessions or when the state file is absent.
 *
 * Pure FACT reporting only: the agent forwards this relationship to the server so
 * the SERVER can resolve cascade-default detection. The agent itself makes NO
 * detection decision based on it (detection judgement stays 100% server-side).
 */
export function getSessionManager(sessionName: string): string | undefined {
  try {
    const displayName = sessionName.replace(/^ist--/, '')
    const statePath = path.join(STATE_SESSIONS_DIR, `${displayName}.json`)
    if (fs.existsSync(statePath)) {
      const data = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
      if (typeof data.manager === 'string' && data.manager.length > 0) return data.manager
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Check if session's profile has detect enabled (default: true)
 * Reads the profile's .md frontmatter for detect: false
 */
export function getSessionDetect(sessionName: string): boolean {
  try {
    const profile = getSessionProfile(sessionName)
    if (!profile) return true  // no profile → detect enabled

    return getProfileDetect(profile)
  } catch {
    return true
  }
}

/**
 * Read detect field from profile frontmatter
 * @returns false only if detect: false is explicitly set
 */
export function getProfileDetect(profileName: string): boolean {
  try {
    const profilePath = path.join(os.homedir(), '.ist', 'profiles', `${profileName}.md`)
    if (!fs.existsSync(profilePath)) return true

    const content = fs.readFileSync(profilePath, 'utf-8')
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/)
    if (!fmMatch) return true

    const detectMatch = fmMatch[1].match(/^detect:\s*(.+)$/m)
    if (!detectMatch) return true

    return detectMatch[1].trim() !== 'false'
  } catch {
    return true
  }
}

/**
 * Get claude_session_id from metadata.json
 * Reads from the latest entry in log_files array
 */
export function getClaudeSessionId(sessionName: string): string | undefined {
  try {
    const metadataPath = path.join(LOGS_DIR, sessionName, 'metadata.json')
    if (!fs.existsSync(metadataPath)) return undefined
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'))

    // Try top-level first (legacy or new format)
    if (metadata.claude_session_id) return metadata.claude_session_id

    // Read from log_files array (latest entry)
    if (metadata.log_files && Array.isArray(metadata.log_files) && metadata.log_files.length > 0) {
      const latest = metadata.log_files[metadata.log_files.length - 1]
      if (latest.claude_session_id) return latest.claude_session_id
    }

    return undefined
  } catch {
    return undefined
  }
}

/**
 * Singleton lock management
 */
export function acquireSingletonLock(instance?: string): boolean {
  const pidFile = getPidFile(instance)
  try {
    const istDir = path.join(os.homedir(), '.ist')
    if (!fs.existsSync(istDir)) {
      fs.mkdirSync(istDir, { recursive: true })
    }

    if (fs.existsSync(pidFile)) {
      const existingPid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10)
      if (!isNaN(existingPid)) {
        try {
          process.kill(existingPid, 0)
          // Process exists - another instance is truly running
          return false
        } catch {
          // Process doesn't exist - stale lock from SIGKILL or crash
          console.log(`[Lock] Removing stale PID file (old PID: ${existingPid})`)
          try { fs.unlinkSync(pidFile) } catch { /* ignore */ }
        }
      } else {
        // Invalid PID in file - remove it
        try { fs.unlinkSync(pidFile) } catch { /* ignore */ }
      }
    }

    fs.writeFileSync(pidFile, String(process.pid))
    return true
  } catch (err) {
    console.error('[Lock] Failed to acquire lock:', err instanceof Error ? err.message : err)
    return false
  }
}

export function releaseSingletonLock(instance?: string): void {
  const pidFile = getPidFile(instance)
  try {
    if (fs.existsSync(pidFile)) {
      const storedPid = parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10)
      if (storedPid === process.pid) {
        fs.unlinkSync(pidFile)
      }
    }
  } catch { /* Ignore */ }
}
