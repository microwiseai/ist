/**
 * Scope -> file path resolution, shared by the state, meta and command layers.
 *
 * READ paths are "effective": for the namespace scope they fall back to the
 * legacy `profiles/` layout when the canonical file does not exist yet.
 * WRITE paths are always canonical; obtaining one for a namespace first runs
 * the lazy legacy -> canonical migration so the write starts from the legacy
 * data rather than an empty file.
 */

import { StateScopeInput, normalizeScope } from './types';
import {
  effectivePath,
  getGlobalStatePath,
  getLegacyNamespaceStatePath,
  getNamespaceStatePath,
  getSessionStatePath,
} from './paths';
import { migrateNamespace } from './namespace-state';

/** X.json -> X.meta.json */
export function metaPathFromValue(valuePath: string): string {
  return valuePath.replace(/\.json$/, '.meta.json');
}

function requireId(scopeId: string | undefined, what: 'Namespace' | 'Session'): string {
  if (!scopeId) {
    throw new Error(`${what} ID required for ${what.toLowerCase()} scope`);
  }
  return scopeId;
}

/** Effective VALUE file path to READ for a scope. */
export function readValuePath(scope: StateScopeInput, scopeId?: string): string {
  switch (normalizeScope(scope)) {
    case 'global':
      return getGlobalStatePath();
    case 'namespace': {
      const id = requireId(scopeId, 'Namespace');
      return effectivePath(getNamespaceStatePath(id), getLegacyNamespaceStatePath(id));
    }
    case 'session':
      return getSessionStatePath(requireId(scopeId, 'Session'));
  }
}

/** Effective META sidecar path to READ for a scope. */
export function readMetaPath(scope: StateScopeInput, scopeId?: string): string {
  if (normalizeScope(scope) === 'namespace') {
    const id = requireId(scopeId, 'Namespace');
    return effectivePath(
      metaPathFromValue(getNamespaceStatePath(id)),
      metaPathFromValue(getLegacyNamespaceStatePath(id))
    );
  }
  return metaPathFromValue(readValuePath(scope, scopeId));
}

/** Canonical VALUE file path to WRITE (runs lazy namespace migration first). */
export function writeValuePath(scope: StateScopeInput, scopeId?: string): string {
  if (normalizeScope(scope) === 'namespace') {
    const id = requireId(scopeId, 'Namespace');
    migrateNamespace(id);
    return getNamespaceStatePath(id);
  }
  return readValuePath(scope, scopeId);
}

/** Canonical META sidecar path to WRITE (runs lazy namespace migration first). */
export function writeMetaPath(scope: StateScopeInput, scopeId?: string): string {
  return metaPathFromValue(writeValuePath(scope, scopeId));
}
