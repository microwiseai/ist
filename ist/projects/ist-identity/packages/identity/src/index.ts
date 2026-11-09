/**
 * @ist/identity — Username generation and identity management.
 */

export { generateUsername, isValidUsername, USERNAME_REGEX } from './generator.js';
export { IdentityClient } from './client.js';
export type { IdentityConfig, Logger, RegisterResult, ChangeResult, LookupResult } from './types.js';
