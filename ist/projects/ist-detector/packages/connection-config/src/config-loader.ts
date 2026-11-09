/**
 * @ist/connection-config - Config Loader
 *
 * Loads configuration from:
 * 1. Environment variables (highest priority)
 * 2. ~/.ist/config.json
 * 3. Defaults (lowest priority)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ConnectionMode,
  ConnectionConfig,
  ConnectionProvider,
  ServiceEndpoints,
  UserConfig,
} from './types.js';
import { createProvider } from './providers.js';
import { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS } from './defaults.js';

/** Environment variable names */
const ENV_VARS = {
  mode: 'IST_MODE',
  detectionServer: 'DETECTION_SERVER',
  statsServer: 'STATS_SERVER',
  authServer: 'AUTH_SERVER',
  dashboardWs: 'DASHBOARD_WS',
  dashboardUrl: 'DASHBOARD_URL',
} as const;

/** Valid connection modes */
const VALID_MODES: ConnectionMode[] = ['local', 'dev-local', 'staging', 'production'];

/** Mode aliases for backward compatibility */
const MODE_ALIASES: Record<string, ConnectionMode> = {
  saas: 'production',
  prod: 'production',
  dev: 'local',
  development: 'local',
};

/**
 * Normalize mode string: resolve aliases, warn on unknown
 */
function normalizeMode(raw: string): ConnectionMode {
  if (VALID_MODES.includes(raw as ConnectionMode)) return raw as ConnectionMode;
  if (MODE_ALIASES[raw]) {
    return MODE_ALIASES[raw];
  }
  console.warn(`[connection-config] Unknown mode "${raw}", falling back to "production"`);
  return 'production';
}

/**
 * Path to the user config file (~/.ist/config.json).
 *
 * Resolved via os.homedir() — NOT process.env.HOME, which is unset on Windows
 * (that made the path cwd-relative, so the config was never found and mode
 * resolution failed). On POSIX os.homedir() still honours $HOME.
 * Resolved per call so a changed home (tests, re-login) is picked up.
 */
export function getUserConfigPath(): string {
  return path.join(os.homedir(), '.ist', 'config.json');
}

/**
 * Load user config from ~/.ist/config.json
 */
export function loadUserConfigPublic(): UserConfig | null {
  return loadUserConfig();
}

function loadUserConfig(): UserConfig | null {
  try {
    const configPath = getUserConfigPath();
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(content);
    }
  } catch {
    // Ignore errors, use defaults
  }
  return null;
}

/**
 * Detect mode from environment or config
 */
function detectMode(userConfig: UserConfig | null): ConnectionMode {
  // 1. Environment variable
  const envMode = process.env[ENV_VARS.mode];
  if (envMode) {
    return normalizeMode(envMode);
  }

  // 2. User config
  if (userConfig?.mode) {
    return normalizeMode(userConfig.mode as string);
  }

  // 3. Auto-detect: if any localhost env var is set, assume local
  if (process.env[ENV_VARS.detectionServer]?.includes('localhost')) {
    return 'local';
  }

  // 4. Default: production (owner decision 2026-11-07, reverses this one throw from
  // 44505c9). Only developers use local and staging, and they set the mode. A new
  // environment with neither IST_MODE nor a config mode should work, not crash
  // (`smon watch` used to die here). An invalid mode value is a separate case.
  return 'production';
}

/**
 * Build the config-file-only endpoint overrides for a mode: the `servers[mode]`
 * slice merged with the mode-agnostic `overrides`. Deliberately EXCLUDES process
 * env vars — those are process/primary-scoped and must NOT leak into per-mirror
 * resolution (a mirror is another mode's endpoint, not the process's own).
 *
 * Shared by both the primary provider (via buildOverrides) and mirror providers
 * (via getDetectionServers) so a `servers[mode]` override applies symmetrically.
 */
export function buildMirrorOverrides(
  mode: ConnectionMode,
  userConfig: UserConfig | null
): Partial<ServiceEndpoints> {
  const overrides: Partial<ServiceEndpoints> = {};

  // Start with mode-specific config from user config
  const modeConfig = userConfig?.servers?.[mode];
  if (modeConfig) {
    Object.assign(overrides, modeConfig);
  }

  // Apply user overrides (regardless of mode)
  if (userConfig?.overrides) {
    Object.assign(overrides, userConfig.overrides);
  }

  return overrides;
}

/**
 * Build endpoint overrides from environment and config
 */
function buildOverrides(
  mode: ConnectionMode,
  userConfig: UserConfig | null
): Partial<ServiceEndpoints> {
  // Config-file overrides (servers[mode] + mode-agnostic overrides)
  const overrides = buildMirrorOverrides(mode, userConfig);

  // Environment variables have highest priority
  if (process.env[ENV_VARS.detectionServer]) {
    overrides.detectionServer = process.env[ENV_VARS.detectionServer];
  }
  if (process.env[ENV_VARS.statsServer]) {
    overrides.statsServer = process.env[ENV_VARS.statsServer];
  }
  if (process.env[ENV_VARS.authServer]) {
    overrides.authServer = process.env[ENV_VARS.authServer];
  }
  if (process.env[ENV_VARS.dashboardWs]) {
    overrides.dashboardWs = process.env[ENV_VARS.dashboardWs];
  }
  if (process.env[ENV_VARS.dashboardUrl]) {
    overrides.dashboardUrl = process.env[ENV_VARS.dashboardUrl];
  }

  return overrides;
}

/** Singleton provider instance */
let cachedProvider: ConnectionProvider | null = null;

/**
 * Get the connection provider (singleton)
 * Loads config on first call, caches for subsequent calls.
 */
export function getProvider(): ConnectionProvider {
  if (!cachedProvider) {
    const userConfig = loadUserConfig();
    const mode = detectMode(userConfig);
    const overrides = buildOverrides(mode, userConfig);
    cachedProvider = createProvider(mode, overrides);
  }
  return cachedProvider;
}

/**
 * Get full connection config
 */
export function getConfig(): ConnectionConfig {
  const provider = getProvider();
  const endpoints = provider.getEndpoints();
  const mode = provider.getMode();

  return {
    ...endpoints,
    mode,
    isDevelopment: mode === 'local' || mode === 'dev-local',
  };
}

/**
 * Reset cached provider (useful for testing or config reload)
 */
export function resetProvider(): void {
  cachedProvider = null;
}

/**
 * Force set mode (useful for testing)
 */
export function setMode(mode: ConnectionMode): ConnectionProvider {
  cachedProvider = createProvider(mode);
  return cachedProvider;
}

/**
 * Write config to ~/.ist/config.json (merged over the existing file).
 *
 * The directory is created recursively and the file is written atomically
 * (temp file in the same directory + rename), so a crash or a concurrent reader
 * never sees a truncated/half-written config.
 */
export function saveConfig(config: Partial<UserConfig>): void {
  const existing = loadUserConfig() || {};
  const merged = { ...existing, ...config };

  const configPath = getUserConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2));
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  resetProvider(); // Clear cache so next getProvider() uses new config
}
