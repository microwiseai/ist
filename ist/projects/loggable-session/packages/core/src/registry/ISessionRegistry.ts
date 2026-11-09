import { ActiveSession, AppConfig, Profile, SessionMetadata } from '../types'

/**
 * Interface for session storage backends
 *
 * Allows different storage strategies:
 * - FileSystemRegistry: Store in custom directory
 * - Default: ~/.ist/
 */
export interface ISessionRegistry {
  /**
   * Get base application directory
   */
  getAppDir(): string

  /**
   * Get logs directory path
   */
  getLogsDir(): string

  /**
   * Get sessions directory path
   */
  getSessionsDir(): string

  /**
   * Get config file path
   */
  getConfigPath(): string

  /**
   * Get tmux session prefix
   * Used to prevent conflicts between different registries
   */
  getTmuxPrefix(): string

  /**
   * Initialize directory structure
   */
  initAppDir(): void

  /**
   * Load application config
   */
  loadConfig(): AppConfig

  /**
   * Save application config
   */
  saveConfig(config: AppConfig): void

  /**
   * Load session metadata
   */
  loadMetadata(logDir: string): SessionMetadata | null

  /**
   * Save session metadata
   */
  saveMetadata(logDir: string, metadata: SessionMetadata): void

  /**
   * Load active session info
   */
  loadActiveSession(name: string): ActiveSession | null

  /**
   * Save active session info
   */
  saveActiveSession(name: string, session: ActiveSession): void

  /**
   * Remove active session info and cleanup processor
   */
  removeActiveSession(name: string): void

  /**
   * Get profiles directory path
   */
  getProfilesDir(): string

  /**
   * Load a profile by name
   * @param name - Profile name
   * @param options - Load options
   * @param options.raw - Retained for signature compatibility; no effect (profiles are self-contained)
   */
  loadProfile(name: string, options?: { raw?: boolean }): Profile | null

  /**
   * Save a profile
   */
  saveProfile(profile: Profile): void

  /**
   * List all profile names
   */
  listProfiles(): string[]

  /**
   * Delete a profile
   */
  deleteProfile(name: string): void
}
