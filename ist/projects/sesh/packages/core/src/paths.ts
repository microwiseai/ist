/**
 * @ist/sesh-core - Path utilities
 * Centralized path management for ~/.ist/ directory structure
 */

import * as os from 'os';
import { join } from 'path';

/** Base IST directory (~/.ist) */
export const IST_BASE = join(os.homedir(), '.ist');

/** Centralized paths object */
export const PATHS = {
  /** Base IST directory */
  base: IST_BASE,

  /** Sesh subdirectory */
  sesh: {
    root: join(IST_BASE, 'sesh'),
    configs: join(IST_BASE, 'sesh', 'configs'),
  },

  /** Prompts directories */
  prompts: {
    root: join(IST_BASE, 'prompts'),
    global: join(IST_BASE, 'prompts', 'global'),
    profiles: join(IST_BASE, 'prompts', 'profiles'),
    sessions: join(IST_BASE, 'prompts', 'sessions'),
  },

  /** Logs directory */
  logs: {
    root: join(IST_BASE, 'logs'),
  },
} as const;

// =============================================================================
// Path helper functions
// =============================================================================

/** Get base IST directory */
export function getIstDir(): string {
  return IST_BASE;
}

// =============================================================================
// Sessions
// =============================================================================

/** Get sessions config directory */
export function getSessionsDir(): string {
  return PATHS.sesh.configs;
}

/** Get path to session config file */
export function getSessionPath(name: string): string {
  return join(PATHS.sesh.configs, `${name}.json`);
}

// =============================================================================
// Prompts
// =============================================================================

/** Get prompts base directory */
export function getPromptsDir(): string {
  return PATHS.prompts.root;
}

/** Get global prompts directory */
export function getGlobalPromptsDir(): string {
  return PATHS.prompts.global;
}

/** Get profile prompts directory */
export function getProfilePromptsDir(profile: string): string {
  return join(PATHS.prompts.profiles, profile);
}

/** Get session prompts directory */
export function getSessionPromptsDir(sessionId: string): string {
  return join(PATHS.prompts.sessions, sessionId);
}

/** Get prompt file path */
export function getPromptPath(
  name: string,
  scope: 'global' | 'profile' | 'session',
  scopeId?: string
): string {
  switch (scope) {
    case 'global':
      return join(PATHS.prompts.global, `${name}.md`);
    case 'profile':
      if (!scopeId) throw new Error('Profile ID required for profile scope');
      return join(PATHS.prompts.profiles, scopeId, `${name}.md`);
    case 'session':
      if (!scopeId) throw new Error('Session ID required for session scope');
      return join(PATHS.prompts.sessions, scopeId, `${name}.md`);
  }
}

// =============================================================================
// Logs
// =============================================================================

/** Get logs directory */
export function getLogsDir(): string {
  return PATHS.logs.root;
}

/** Get session logs directory */
export function getSessionLogsDir(sessionId: string): string {
  return join(PATHS.logs.root, sessionId);
}

/** Get session config path (alias for getSessionPath for SSOT) */
export function getSessionConfigPath(name: string): string {
  return getSessionPath(name);
}
