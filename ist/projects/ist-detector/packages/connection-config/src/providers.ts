/**
 * @ist/connection-config - Connection Providers (DIP implementations)
 *
 * Concrete implementations of ConnectionProvider interface.
 * Each provider handles a specific deployment mode.
 */

import {
  ConnectionMode,
  ConnectionProvider,
  ServiceEndpoints,
} from './types.js';
import { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS } from './defaults.js';

/**
 * Base provider with common functionality
 */
abstract class BaseConnectionProvider implements ConnectionProvider {
  protected endpoints: ServiceEndpoints;
  protected mode: ConnectionMode;

  constructor(mode: ConnectionMode, defaults: ServiceEndpoints, overrides?: Partial<ServiceEndpoints>) {
    this.mode = mode;
    this.endpoints = { ...defaults, ...overrides };
  }

  getMode(): ConnectionMode {
    return this.mode;
  }

  getEndpoints(): ServiceEndpoints {
    return { ...this.endpoints };
  }

  getEndpoint<K extends keyof ServiceEndpoints>(key: K): ServiceEndpoints[K] {
    return this.endpoints[key];
  }
}

/**
 * Local development provider
 * Uses localhost URLs for all services
 */
export class LocalConnectionProvider extends BaseConnectionProvider {
  constructor(overrides?: Partial<ServiceEndpoints>) {
    super('local', LOCAL_DEFAULTS, overrides);
  }
}

/**
 * Dev-local provider
 * Uses remote dev API with local dashboard
 */
export class DevLocalConnectionProvider extends BaseConnectionProvider {
  constructor(overrides?: Partial<ServiceEndpoints>) {
    super('dev-local', DEV_LOCAL_DEFAULTS, overrides);
  }
}

/**
 * Staging provider
 * Uses dev API with staging dashboard
 */
export class StagingConnectionProvider extends BaseConnectionProvider {
  constructor(overrides?: Partial<ServiceEndpoints>) {
    super('staging', STAGING_DEFAULTS, overrides);
  }
}

/**
 * Production provider
 * Uses production URLs (ism.microwiseai.com)
 */
export class ProductionConnectionProvider extends BaseConnectionProvider {
  constructor(overrides?: Partial<ServiceEndpoints>) {
    super('production', PRODUCTION_DEFAULTS, overrides);
  }
}

/**
 * Factory function to create the appropriate provider
 */
export function createProvider(
  mode: ConnectionMode,
  overrides?: Partial<ServiceEndpoints>
): ConnectionProvider {
  switch (mode) {
    case 'local':
      return new LocalConnectionProvider(overrides);
    case 'dev-local':
      return new DevLocalConnectionProvider(overrides);
    case 'staging':
      return new StagingConnectionProvider(overrides);
    case 'production':
      return new ProductionConnectionProvider(overrides);
    default:
      // fail-loud: do NOT silently fall back to production for an unknown mode.
      throw new Error(
        `[connection-config] Unknown mode "${mode}". Expected one of: ` +
        `local | dev-local | staging | production.`,
      );
  }
}
