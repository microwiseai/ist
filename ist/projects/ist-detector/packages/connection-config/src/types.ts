/**
 * @ist/connection-config - Types
 *
 * DIP (Dependency Inversion Principle) interfaces for connection configuration.
 * High-level modules depend on abstractions, not concrete implementations.
 */

/** Connection mode */
export type ConnectionMode = 'local' | 'dev-local' | 'staging' | 'production';

/** Service endpoints configuration */
export interface ServiceEndpoints {
  /** Detection server WebSocket URL */
  detectionServer: string;

  /** Stats server HTTP URL */
  statsServer: string;

  /** Auth server HTTP URL */
  authServer: string;

  /** Dashboard WebSocket URL (for UI clients) */
  dashboardWs: string;

  /** Main dashboard URL */
  dashboardUrl: string;

  /** Detection API server HTTP URL (agent → server communication) */
  detectionApiServer: string;
}

/** Full connection configuration */
export interface ConnectionConfig extends ServiceEndpoints {
  /** Current mode */
  mode: ConnectionMode;

  /** Whether running in development */
  isDevelopment: boolean;
}

/**
 * Connection provider interface (DIP abstraction)
 * Implementations: LocalConnectionProvider, DevLocalConnectionProvider,
 *                  StagingConnectionProvider, ProductionConnectionProvider
 */
export interface ConnectionProvider {
  /** Get the connection mode */
  getMode(): ConnectionMode;

  /** Get all service endpoints */
  getEndpoints(): ServiceEndpoints;

  /** Get specific endpoint by key */
  getEndpoint<K extends keyof ServiceEndpoints>(key: K): ServiceEndpoints[K];
}

/** User config file structure (~/.ist/config.json) */
export interface UserConfig {
  mode?: ConnectionMode | string;
  servers?: {
    local?: Partial<ServiceEndpoints>;
    'dev-local'?: Partial<ServiceEndpoints>;
    staging?: Partial<ServiceEndpoints>;
    production?: Partial<ServiceEndpoints>;
  };
  /** Override specific endpoints regardless of mode */
  overrides?: Partial<ServiceEndpoints>;
  /** Mirror modes: agent sends captures to these modes' detectionApiServer in addition to primary */
  mirrors?: string[];
}
