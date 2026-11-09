/**
 * Namespace State
 *
 * A namespace is a named, flat `{ key: value }` store, identical in shape to
 * the session and global stores. It is the host-neutral generalisation of the
 * former "profile" scope — a host such as a session CLI may map its profiles
 * onto namespaces, but this package does not know about profiles.
 *
 * Storage:
 *   canonical  ~/.ist/state/namespaces/<n>.json   (+ <n>.meta.json sidecar)
 *   legacy     ~/.ist/state/profiles/<n>.json     (+ <n>.meta.json sidecar)
 *
 * Reads use the canonical file, falling back to the legacy file. The first
 * write to a namespace lazily copies the legacy value + meta files into the
 * canonical location ({@link migrateNamespace}); the legacy files are left in
 * place. Listing returns the union of both directories.
 */

import * as fs from 'fs';
import {
  getNamespacesDir,
  getLegacyNamespacesDir,
  getNamespaceStatePath,
  getLegacyNamespaceStatePath,
  resolveNamespaceStatePath,
} from './paths';
import { atomicCopyIfAbsent, readJsonObject } from './atomic';

/** A namespace's state object. */
export interface NamespaceState {
  [key: string]: unknown;
}

/** X.json -> X.meta.json */
function metaOf(valuePath: string): string {
  return valuePath.replace(/\.json$/, '.meta.json');
}

/**
 * Lazily migrate one namespace from the legacy layout to the canonical one.
 *
 * For the value file and its `.meta.json` sidecar independently: if the
 * canonical file is absent and the legacy file exists, the legacy file is
 * atomically copied to the canonical path. Legacy files are never deleted.
 * Idempotent; safe to call before every write.
 *
 * @returns true if anything was copied.
 */
export function migrateNamespace(namespace: string): boolean {
  const canonical = getNamespaceStatePath(namespace);
  const legacy = getLegacyNamespaceStatePath(namespace);
  const copiedValue = atomicCopyIfAbsent(legacy, canonical);
  const copiedMeta = atomicCopyIfAbsent(metaOf(legacy), metaOf(canonical));
  return copiedValue || copiedMeta;
}

function listValueIds(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter(n => n.endsWith('.json') && !n.endsWith('.meta.json'))
      .map(n => n.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

/**
 * Load a namespace's state (canonical, else legacy fallback).
 *
 * Tolerant by design: a missing file or unparseable / non-object JSON yields
 * an empty object rather than throwing.
 */
export function loadNamespaceState(namespace: string): NamespaceState {
  return readJsonObject(resolveNamespaceStatePath(namespace)) as NamespaceState;
}

/** True if the namespace has a state file in either the canonical or legacy layout. */
export function hasNamespaceState(namespace: string): boolean {
  return (
    fs.existsSync(getNamespaceStatePath(namespace)) ||
    fs.existsSync(getLegacyNamespaceStatePath(namespace))
  );
}

/**
 * List every namespace that has a state file — the de-duplicated, sorted union
 * of the canonical and legacy directories. `.meta.json` sidecars are excluded.
 */
export function listNamespacesWithState(): string[] {
  const ids = new Set<string>([
    ...listValueIds(getNamespacesDir()),
    ...listValueIds(getLegacyNamespacesDir()),
  ]);
  return [...ids].sort();
}

// ---------------------------------------------------------------------------
// Deprecated profile-named aliases (identical behaviour)
// ---------------------------------------------------------------------------

/** @deprecated Use {@link NamespaceState}. */
export type ProfileState = NamespaceState;

/** @deprecated Use {@link loadNamespaceState}. */
export const loadProfileState: (profileName: string) => ProfileState = loadNamespaceState;

/** @deprecated Use {@link hasNamespaceState}. */
export const hasProfileState: (profileName: string) => boolean = hasNamespaceState;

/** @deprecated Use {@link listNamespacesWithState}. */
export const listProfilesWithState: () => string[] = listNamespacesWithState;
