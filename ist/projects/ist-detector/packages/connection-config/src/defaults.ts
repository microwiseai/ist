/**
 * @ist/connection-config - Default configurations
 *
 * Single source of truth for all default endpoints.
 */

import { ServiceEndpoints } from './types.js';

/**
 * Default local development endpoints.
 *
 * Note (ADR-010): port 3100 here points to a LOCAL server-saas / monitor-server
 * instance. The detector-agent no longer runs a local WS relay (StatusRelay was
 * removed), so `ws://localhost:3100/ws` is the local *server* WS endpoint, not an
 * agent-hosted relay. `dashboardWs` is the server WS the dashboard subscribes to.
 */
export const LOCAL_DEFAULTS: ServiceEndpoints = {
  detectionServer: 'ws://localhost:3100/ws',
  statsServer: 'http://localhost:3100',
  authServer: 'http://localhost:3300',
  dashboardWs: 'ws://localhost:3100/ws',
  dashboardUrl: 'http://localhost:5173',
  detectionApiServer: 'http://localhost:3100',
};

/** Default dev-local endpoints (remote API + local dashboard) */
export const DEV_LOCAL_DEFAULTS: ServiceEndpoints = {
  detectionServer: 'wss://dev-api.ism.microwiseai.com/ws',
  statsServer: 'https://dev-api.ism.microwiseai.com',
  authServer: 'https://ist-auth.sisung-kim1.workers.dev',
  dashboardWs: 'wss://dev-api.ism.microwiseai.com/ws',
  dashboardUrl: 'http://localhost:5180',
  detectionApiServer: 'https://dev-api.ism.microwiseai.com',
};

/** Default staging endpoints */
export const STAGING_DEFAULTS: ServiceEndpoints = {
  detectionServer: 'wss://dev-api.ism.microwiseai.com/ws',
  statsServer: 'https://ist-token-worker-staging.sisung-kim1.workers.dev',  // Token Worker (staging)
  authServer: 'https://ist-auth.sisung-kim1.workers.dev',
  dashboardWs: 'wss://dev-api.ism.microwiseai.com/ws',
  dashboardUrl: 'https://ist-monitor-staging.pages.dev',
  detectionApiServer: 'https://dev-api.ism.microwiseai.com',
};

/** Default production endpoints */
export const PRODUCTION_DEFAULTS: ServiceEndpoints = {
  detectionServer: 'wss://api.ism.microwiseai.com/ws',
  statsServer: 'https://tokens.ism.microwiseai.com',  // Token Worker (D1)
  authServer: 'https://ist-auth.sisung-kim1.workers.dev',
  dashboardWs: 'wss://api.ism.microwiseai.com/ws',
  dashboardUrl: 'https://ism.microwiseai.com',
  detectionApiServer: 'https://api.ism.microwiseai.com',
};

/**
 * Port mappings for local development.
 *
 * `detectionServer: 3100` is the local server-saas / monitor-server port. After
 * ADR-010 (local WS relay removed) nothing else binds 3100 locally, so the prior
 * server-saas vs StatusRelay port conflict no longer occurs.
 */
export const LOCAL_PORTS = {
  detectionServer: 3100,
  statsServer: 3200,
  authServer: 3300,
  dashboard: 5173,
} as const;
