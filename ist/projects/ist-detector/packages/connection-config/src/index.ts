/**
 * @ist/connection-config
 *
 * Centralized connection configuration for IST services.
 * DIP-based architecture supporting local, dev-local, staging, and production modes.
 *
 * ## Simple Usage (for most consumers)
 *
 * ```typescript
 * import { getDetectionServer, getStatsServer } from '@ist/connection-config';
 *
 * // Just get URLs - no need to know about modes or config
 * const wsUrl = getDetectionServer();
 * const statsUrl = getStatsServer();
 * ```
 *
 * ## Advanced Usage
 *
 * ```typescript
 * import { getConfig, setMode, saveConfig } from '@ist/connection-config';
 *
 * // Get full config
 * const config = getConfig();
 * console.log(config.mode); // 'local' | 'dev-local' | 'staging' | 'production'
 *
 * // Force mode (testing)
 * setMode('local');
 *
 * // Persist mode to ~/.ist/config.json
 * saveConfig({ mode: 'local' });
 * ```
 */

// Re-export types
export type {
  ConnectionMode,
  ConnectionConfig,
  ConnectionProvider,
  ServiceEndpoints,
  UserConfig,
} from './types.js';

// Re-export providers (for advanced use)
export {
  LocalConnectionProvider,
  DevLocalConnectionProvider,
  StagingConnectionProvider,
  ProductionConnectionProvider,
  createProvider,
} from './providers.js';

// Re-export config loader
export {
  getProvider,
  getConfig,
  resetProvider,
  setMode,
  saveConfig,
  loadUserConfigPublic,
  getUserConfigPath,
} from './config-loader.js';

// Re-export defaults (for reference)
export { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS, LOCAL_PORTS } from './defaults.js';

// Re-export credentials (for user authentication)
export {
  getCredentials,
  getLoggedInUserId,
  getToken,
  isLoggedIn,
  CREDENTIALS_FILE,
  CREDENTIALS_JSON_FILE,
  TOKEN_ENV_VAR,
  type Credentials,
} from './credentials.js';

// ============================================================
// SIMPLE API - Most consumers only need these
// ============================================================

import { getProvider } from './config-loader.js';
import { loadUserConfigPublic, buildMirrorOverrides } from './config-loader.js';
import { createProvider } from './providers.js';
import type { ConnectionMode } from './types.js';

/**
 * Get detection server WebSocket URL
 * @example
 * const url = getDetectionServer();
 * // local: 'ws://localhost:3100'
 * // production: 'wss://api.ism.microwiseai.com'
 */
export function getDetectionServer(): string {
  return getProvider().getEndpoint('detectionServer');
}

/**
 * Get stats server HTTP URL
 * @example
 * const url = getStatsServer();
 * // local: 'http://localhost:3100'
 * // production: 'https://tokens.ism.microwiseai.com'
 */
export function getStatsServer(): string {
  return getProvider().getEndpoint('statsServer');
}

/**
 * Get auth server HTTP URL
 * @example
 * const url = getAuthServer();
 * // local: 'http://localhost:3300'
 * // production: 'https://ist-auth.sisung-kim1.workers.dev'
 */
export function getAuthServer(): string {
  return getProvider().getEndpoint('authServer');
}

/**
 * Get dashboard WebSocket URL (for UI clients)
 * @example
 * const url = getDashboardWs();
 * // local: 'ws://localhost:3100'
 * // production: 'wss://api.ism.microwiseai.com'
 */
export function getDashboardWs(): string {
  return getProvider().getEndpoint('dashboardWs');
}

/**
 * Get dashboard URL
 * @example
 * const url = getDashboardUrl();
 * // local: 'http://localhost:5173'
 * // production: 'https://ism.microwiseai.com'
 */
export function getDashboardUrl(): string {
  return getProvider().getEndpoint('dashboardUrl');
}

/**
 * Get detection API server HTTP URL (agent → server communication)
 * @example
 * const url = getDetectionApiServer();
 * // local: 'http://localhost:3100'
 * // production: 'https://api.ism.microwiseai.com'
 */
export function getDetectionApiServer(): string {
  return getProvider().getEndpoint('detectionApiServer');
}

/** Matches an explicit endpoint URL (http/https/ws/wss) used as a raw mirror entry. */
const MIRROR_URL_RE = /^(https?|wss?):\/\//i;

/**
 * Get detection API server URLs (primary + mirrors).
 * Primary = current mode's detectionApiServer (honours servers[mode] + overrides + env).
 * Mirrors = entries in ~/.ist/config.json "mirrors", each either:
 *   - an explicit URL (http/https/ws/wss) — used verbatim, OR
 *   - a mode name — that mode's detectionApiServer, with its servers[mode] override applied.
 * Override: DETECTION_SERVERS env var (comma-separated) replaces everything.
 *
 * @example
 * // config.json: { "mode": "production", "mirrors": ["staging"] }
 * getDetectionServers()
 * // => ["https://api.ism.microwiseai.com", "https://dev-api.ism.microwiseai.com"]
 * @example
 * // config.json: { "mode": "production", "mirrors": ["http://165.245.181.203:3399"] }
 * getDetectionServers()
 * // => ["https://api.ism.microwiseai.com", "http://165.245.181.203:3399"]
 */
export function getDetectionServers(): string[] {
  // Environment override takes precedence
  const envServers = process.env.DETECTION_SERVERS;
  if (envServers) {
    const urls = envServers.split(',').map(s => s.trim()).filter(Boolean);
    if (urls.length > 0) return urls;
  }

  // Primary: current mode's detectionApiServer
  const primary = getDetectionApiServer();
  const urls = [primary];

  // Mirrors: read from user config
  const userConfig = loadUserConfigPublic();
  if (userConfig?.mirrors && Array.isArray(userConfig.mirrors)) {
    const currentMode = getMode();
    for (const mirror of userConfig.mirrors) {
      if (typeof mirror !== 'string' || !mirror) continue;

      // Explicit URL passthrough — used verbatim. Avoids the createProvider
      // fail-loud throw (and the old silent default:->production trap) for a
      // raw endpoint that is not a mode name.
      if (MIRROR_URL_RE.test(mirror)) {
        if (!urls.includes(mirror)) urls.push(mirror);
        continue;
      }

      if (mirror === currentMode) continue; // skip self
      try {
        // Apply the mirror mode's servers[mode] (+overrides) so a config override
        // is honoured symmetrically with the primary — not just raw defaults.
        const mirrorOverrides = buildMirrorOverrides(mirror as ConnectionMode, userConfig);
        const mirrorProvider = createProvider(mirror as ConnectionMode, mirrorOverrides);
        const mirrorUrl = mirrorProvider.getEndpoint('detectionApiServer');
        if (mirrorUrl && !urls.includes(mirrorUrl)) {
          urls.push(mirrorUrl);
        }
      } catch {
        // Invalid mode (createProvider is fail-loud) — skip gracefully.
      }
    }
  }

  return urls;
}

/**
 * Check if running in local mode
 */
export function isLocalMode(): boolean {
  return getProvider().getMode() === 'local';
}

/**
 * Check if running in production mode
 */
export function isProductionMode(): boolean {
  return getProvider().getMode() === 'production';
}

/**
 * Get current mode
 */
export function getMode(): ConnectionMode {
  return getProvider().getMode();
}
