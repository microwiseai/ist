import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { ActiveSession, AppConfig, Profile, SessionMetadata } from '../types'
import { ISessionRegistry } from './ISessionRegistry'
import { parseProfileFrontmatter, serializeProfileFrontmatter } from './profileFrontmatter'
import { killRecordedProcess, streamerMarker } from '../process-identity'

/**
 * Options for custom registry configuration
 */
export type FileSystemRegistryOptions = {
  basePath: string  // Custom directory (required if using options)
  prefix: string    // Tmux session prefix (required if using options)
}

/**
 * File system based session registry
 *
 * Stores all session data in a configurable directory.
 *
 * Default mode (no options):
 *   basePath: ~/.ist/
 *   prefix: ist-
 *
 * Custom mode (with options):
 *   Both basePath and prefix are required to prevent conflicts
 */
export class FileSystemRegistry implements ISessionRegistry {
  private readonly basePath: string
  private readonly prefix: string

  /**
   * Create a new FileSystemRegistry
   *
   * @param options - If provided, BOTH basePath and prefix are required
   *                  If not provided, uses default (~/.ist/, ist-)
   *
   * @example
   * // Default (CLI mode)
   * const registry = new FileSystemRegistry()
   *
   * @example
   * // Custom (isolated project)
   * const registry = new FileSystemRegistry({
   *   basePath: '/my-project/.sessions',
   *   prefix: 'myproject'
   * })
   */
  constructor(options?: FileSystemRegistryOptions) {
    if (options) {
      // Custom mode: both required
      this.basePath = path.resolve(options.basePath)
      this.prefix = options.prefix
    } else {
      // Default mode
      const homeDir = os.homedir()
      if (!homeDir) {
        throw new Error('Cannot determine home directory')
      }
      this.basePath = path.join(homeDir, '.ist')
      this.prefix = 'ist-'
    }
  }

  getAppDir(): string {
    return this.basePath
  }

  getLogsDir(): string {
    return path.join(this.basePath, 'logs')
  }

  getSessionsDir(): string {
    return path.join(this.basePath, 'sessions')
  }

  getConfigPath(): string {
    return path.join(this.basePath, 'config.json')
  }

  getTmuxPrefix(): string {
    return this.prefix
  }

  initAppDir(): void {
    const appDir = this.getAppDir()
    const logsDir = this.getLogsDir()
    const sessionsDir = this.getSessionsDir()
    const configPath = this.getConfigPath()

    // Create directories
    if (!fs.existsSync(appDir)) {
      fs.mkdirSync(appDir, { recursive: true })
    }
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true })
    }
    if (!fs.existsSync(sessionsDir)) {
      fs.mkdirSync(sessionsDir, { recursive: true })
    }

    // Create default config
    if (!fs.existsSync(configPath)) {
      const defaultConfig: AppConfig = {
        log_retention_days: 30,
        auto_compress: false
      }
      fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2))
    }
  }

  loadConfig(): AppConfig {
    const configPath = this.getConfigPath()
    if (!fs.existsSync(configPath)) {
      this.initAppDir()
    }
    const content = fs.readFileSync(configPath, 'utf-8')
    return JSON.parse(content) as AppConfig
  }

  saveConfig(config: AppConfig): void {
    const configPath = this.getConfigPath()
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2))
  }

  loadMetadata(logDir: string): SessionMetadata | null {
    const metadataPath = path.join(logDir, 'metadata.json')
    if (!fs.existsSync(metadataPath)) {
      return null
    }
    const content = fs.readFileSync(metadataPath, 'utf-8')
    return JSON.parse(content) as SessionMetadata
  }

  saveMetadata(logDir: string, metadata: SessionMetadata): void {
    const metadataPath = path.join(logDir, 'metadata.json')
    fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2))
  }

  loadActiveSession(name: string): ActiveSession | null {
    const sessionPath = path.join(this.getSessionsDir(), `${name}.json`)
    if (!fs.existsSync(sessionPath)) {
      return null
    }
    const content = fs.readFileSync(sessionPath, 'utf-8')
    return JSON.parse(content) as ActiveSession
  }

  saveActiveSession(name: string, session: ActiveSession): void {
    const sessionPath = path.join(this.getSessionsDir(), `${name}.json`)
    fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2))
  }

  removeActiveSession(name: string, options?: { silent?: boolean }): void {
    const sessionPath = path.join(this.getSessionsDir(), `${name}.json`)
    const silent = options?.silent ?? false

    if (fs.existsSync(sessionPath)) {
      // Load session to stop processor
      try {
        const session = this.loadActiveSession(name)
        if (session) {
          // Priority 1: kill the recorded processor — ONLY the process this package spawned: same
          // start time as recorded (pid-reuse safe) and this session's streamer marker in its
          // command line (old records without a start time: marker only). Never throws.
          const outcome = killRecordedProcess({
            pid: session.processor_pid,
            identity: session.processor_identity,
            marker: session.tmux_session ? streamerMarker(session.tmux_session) : undefined,
          })
          if (outcome === 'killed' && !silent) {
            console.log(`   Killed processor (PID ${session.processor_pid})`)
          }

          // Priority 2: Stop processor using tmux commands (for pipe-pane processors)
          if (session.tmux_session) {
            try {
              const { getProcessorType } = require('../config')
              const { ProcessorFactory } = require('../processors/ProcessorFactory')

              const processorType = getProcessorType()
              const processor = ProcessorFactory.create(processorType)
              processor.stop(session.tmux_session)

              if (!silent) console.log(`   Stopped background processor (${processorType})`)
            } catch (error) {
              // Session might already be gone, ignore error
            }
          }

          // (The former Priority 3 — `pkill -f 'node.*<session>'` — is gone: a command-line
          // pattern also matched unrelated processes, e.g. a shell whose command mentioned the
          // session. Session-side processes are closed by backend.killSession in stop().)
        }
      } catch (error) {
        // Ignore errors when loading session
      }

      // Remove session file
      fs.unlinkSync(sessionPath)
    }
  }

  getProfilesDir(): string {
    return path.join(this.basePath, 'profiles')
  }

  /**
   * Read and parse a profile file (.md preferred over .json)
   * @internal
   */
  private loadRawProfile(name: string): Profile | null {
    const profilesDir = this.getProfilesDir()

    // Priority 1: Markdown format (.md)
    const mdPath = path.join(profilesDir, `${name}.md`)
    if (fs.existsSync(mdPath)) {
      const content = fs.readFileSync(mdPath, 'utf-8')
      return parseProfileFrontmatter(content)
    }

    // Priority 2: JSON format (.json) - fallback for legacy
    const jsonPath = path.join(profilesDir, `${name}.json`)
    if (fs.existsSync(jsonPath)) {
      const content = fs.readFileSync(jsonPath, 'utf-8')
      return JSON.parse(content) as Profile
    }

    return null
  }

  /**
   * Load a profile by name, exactly as declared (profiles are self-contained)
   * Supports both Markdown (.md) and JSON (.json) formats
   * Priority: .md > .json (markdown is preferred)
   *
   * @param name - Profile name
   * @param options - Load options
   * @param options.raw - Retained for signature compatibility; no effect
   * @returns The parsed profile, or null if not found
   */
  loadProfile(name: string, options?: { raw?: boolean }): Profile | null {
    const profile = this.loadRawProfile(name)
    if (!profile) return null

    // Profile inheritance is retired (P3/P4): no chain walk, no inheritedPrompts,
    // no job merge — the profile is returned exactly as parsed.
    void options
    return profile
  }

  /**
   * Save a profile
   * Saves in Markdown format (.md) and removes legacy JSON if exists
   */
  saveProfile(profile: Profile): void {
    const profilesDir = this.getProfilesDir()
    if (!fs.existsSync(profilesDir)) {
      fs.mkdirSync(profilesDir, { recursive: true })
    }

    // Save as Markdown format (.md)
    const mdPath = path.join(profilesDir, `${profile.name}.md`)
    const content = serializeProfileFrontmatter(profile)
    fs.writeFileSync(mdPath, content)

    // Remove legacy JSON file if exists (migration)
    const jsonPath = path.join(profilesDir, `${profile.name}.json`)
    if (fs.existsSync(jsonPath)) {
      fs.unlinkSync(jsonPath)
    }
  }

  /**
   * List all profile names
   * Returns both .md and .json profiles (deduplicated)
   */
  listProfiles(): string[] {
    const profilesDir = this.getProfilesDir()
    if (!fs.existsSync(profilesDir)) {
      return []
    }

    const profiles = new Set<string>()
    const files = fs.readdirSync(profilesDir)

    for (const file of files) {
      if (file.endsWith('.md')) {
        profiles.add(file.replace('.md', ''))
      } else if (file.endsWith('.json')) {
        profiles.add(file.replace('.json', ''))
      }
    }

    return Array.from(profiles).sort()
  }

  /**
   * Delete a profile
   * Removes both .md and .json versions if they exist
   */
  deleteProfile(name: string): void {
    const profilesDir = this.getProfilesDir()

    const mdPath = path.join(profilesDir, `${name}.md`)
    if (fs.existsSync(mdPath)) {
      fs.unlinkSync(mdPath)
    }

    const jsonPath = path.join(profilesDir, `${name}.json`)
    if (fs.existsSync(jsonPath)) {
      fs.unlinkSync(jsonPath)
    }
  }
}
