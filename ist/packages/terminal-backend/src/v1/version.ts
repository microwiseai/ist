import { createRequire } from 'module'

/**
 * Package version reported by v1 backends (CapabilityUnsupported.version) — read from package.json
 * at runtime (src/v1 and dist/v1 are both two levels below the package root), so a release bump
 * can never drift from it.
 */
export const PACKAGE_VERSION: string = (createRequire(import.meta.url)('../../package.json') as { version: string }).version
