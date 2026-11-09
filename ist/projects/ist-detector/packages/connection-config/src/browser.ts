/**
 * @ist/connection-config - Browser-safe exports
 *
 * This module exports only constants that can be used in browser environments.
 * It does NOT import config-loader.ts which uses Node.js fs/process.
 */

// Re-export types (safe for browser)
export type {
  ConnectionMode,
  ServiceEndpoints,
} from './types.js';

// Import and re-export defaults (safe for browser - just constants)
import { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS, LOCAL_PORTS } from './defaults.js';
export { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS, LOCAL_PORTS };

import type { ConnectionMode } from './types.js';

/**
 * Production-line hostnames recognized by this shared (prod) config.
 * Any other host (including the retired experimental room-dashboard*.pages.dev
 * hosts) is intentionally NOT here and fails loud to non-prod (local) endpoints.
 */
const PRODUCTION_HOSTS = new Set<string>([
  'ism.microwiseai.com',
  'isession-monitor.pages.dev',
]);

/**
 * Staging hostnames (exact match only — deploy previews such as
 * <hash>.ist-monitor-staging.pages.dev are NOT accepted and fail loud).
 * ist-monitor-staging-v2.pages.dev = dashboard paywall staging host.
 */
const STAGING_HOSTS = new Set<string>([
  'ist-monitor-staging.pages.dev',
  'ist-monitor-staging-v2.pages.dev',
]);

/**
 * Determine mode based on hostname (browser-safe).
 *
 * fail-loud: an unrecognized hostname is NOT silently treated as production.
 * Inheriting production endpoints for an unknown host risks an experimental/preview
 * page hitting real prod data. Instead we log loudly and return a safe, non-prod
 * mode ('local' → localhost endpoints), so the page fails to connect *visibly*
 * rather than silently reading/writing production.
 *
 * @param hostname Current hostname (e.g., window.location.hostname)
 */
export function getModeFromHostname(hostname: string): ConnectionMode {
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'local';
  }
  if (STAGING_HOSTS.has(hostname)) {
    return 'staging';
  }
  if (PRODUCTION_HOSTS.has(hostname)) {
    return 'production';
  }
  // fail-loud: unknown host → do NOT fall back to production.
  console.error(
    `[connection-config] Unrecognized hostname "${hostname}" is not in the known ` +
    `local/staging/production allowlist. Refusing to silently fall back to PRODUCTION ` +
    `(would risk hitting prod data). Returning safe non-prod mode "local". ` +
    `If this is a real environment, add the host here or resolve it in a dedicated resolver.`,
  );
  return 'local';
}

/**
 * Get endpoints based on hostname (browser-safe)
 * @param hostname Current hostname
 */
export function getEndpointsForHostname(hostname: string) {
  const mode = getModeFromHostname(hostname);
  switch (mode) {
    case 'local':
      return LOCAL_DEFAULTS;
    case 'dev-local':
      return DEV_LOCAL_DEFAULTS;
    case 'staging':
      return STAGING_DEFAULTS;
    case 'production':
      return PRODUCTION_DEFAULTS;
  }
}
