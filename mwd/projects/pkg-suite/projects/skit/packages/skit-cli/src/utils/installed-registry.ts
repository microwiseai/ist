/**
 * Registry for tracking installed skit packages
 */

import { readFile, writeFile, mkdir, rm, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

const REGISTRY_PATH = '~/.ist/installed-kits.json';

/**
 * Installed kit entry
 */
export interface InstalledKit {
  version: string;
  installedAt: string;
  files: string[];  // paths to installed files (with ~)
  /**
   * Profile permission overlays applied by this kit on install
   * (profileName -> allowedTools entries added). Recorded so uninstall can
   * revert exactly what was granted. Absent for kits with no overlays.
   */
  profileGrants?: Record<string, string[]>;
}

/**
 * Registry structure
 */
export interface InstalledRegistry {
  [packageName: string]: InstalledKit;
}

/**
 * Expand ~ to home directory
 */
export function expandPath(path: string): string {
  if (path.startsWith('~/')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/**
 * Contract path to use ~ for home directory
 */
export function contractPath(path: string): string {
  const home = homedir();
  if (path.startsWith(home)) {
    return '~' + path.slice(home.length);
  }
  return path;
}

/**
 * Get the registry file path
 */
function getRegistryPath(): string {
  return expandPath(REGISTRY_PATH);
}

/**
 * Read the installed kits registry
 */
export async function readRegistry(): Promise<InstalledRegistry> {
  const registryPath = getRegistryPath();
  try {
    const content = await readFile(registryPath, 'utf-8');
    return JSON.parse(content) as InstalledRegistry;
  } catch {
    return {};
  }
}

/**
 * Write the installed kits registry
 */
export async function writeRegistry(registry: InstalledRegistry): Promise<void> {
  const registryPath = getRegistryPath();
  await mkdir(dirname(registryPath), { recursive: true });
  await writeFile(registryPath, JSON.stringify(registry, null, 2), 'utf-8');
}

/**
 * Get installed kit info
 */
export async function getInstalledKit(packageName: string): Promise<InstalledKit | null> {
  const registry = await readRegistry();
  return registry[packageName] || null;
}

/**
 * Register an installed kit
 */
export async function registerInstalledKit(
  packageName: string,
  version: string,
  files: string[],
  profileGrants?: Record<string, string[]>
): Promise<void> {
  const registry = await readRegistry();

  registry[packageName] = {
    version,
    installedAt: new Date().toISOString(),
    files: files.map(contractPath),
    ...(profileGrants && Object.keys(profileGrants).length > 0 ? { profileGrants } : {}),
  };

  await writeRegistry(registry);
}

/**
 * Unregister a kit
 */
export async function unregisterKit(packageName: string): Promise<void> {
  const registry = await readRegistry();
  delete registry[packageName];
  await writeRegistry(registry);
}

/**
 * Shared merged files (several kits merge entries into ONE file, e.g.
 * permission-packs.json). Never deleted by file cleanup — deleting it would
 * drop every other kit's entries.
 */
export function isMergedFile(file: string): boolean {
  return file.endsWith('permission-packs.json');
}

/** Canonical comparison key for a recorded/target path (`~`-contracted). */
function pathKey(file: string): string {
  return contractPath(expandPath(file));
}

/**
 * Paths recorded by installed kits OTHER than `packageName`
 * (key → owning kit names). Used for the ownership check and the install-time
 * shared-path warning.
 */
export function pathsOwnedByOthers(
  registry: InstalledRegistry,
  packageName: string
): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [name, kit] of Object.entries(registry)) {
    if (name === packageName) continue;
    for (const f of kit.files ?? []) {
      const k = pathKey(f);
      owners.set(k, [...(owners.get(k) ?? []), name]);
    }
  }
  return owners;
}

/** Result of {@link removeKitFiles}. */
export interface RemoveKitFilesResult {
  /** Files deleted (or, under dryRun, that would be deleted). */
  removed: string[];
  /** Files kept because another installed kit also records them. */
  keptShared: Array<{ file: string; owners: string[] }>;
  /** Files kept because the new version installs them again (upgrade). */
  keptInNewVersion: string[];
  /** Shared merged files (permission-packs.json) — never deleted here. */
  keptMerged: string[];
  failed: Array<{ file: string; error: string }>;
}

/**
 * Remove the files recorded for `packageName`, with an OWNERSHIP check:
 *  - a path another installed kit also records is KEPT (cross-kit delete bug:
 *    archkit 0.3.0→0.4.0 deleted debug-kit's prompts/global/arch-lint.md);
 *  - `keep` (the new version's target paths, on upgrade) is KEPT — only files
 *    dropped by the new version are deleted;
 *  - merged shared files (permission-packs.json) are never deleted.
 * Does not touch the registry entry itself.
 */
export async function removeKitFiles(
  packageName: string,
  options: { keep?: Iterable<string>; dryRun?: boolean } = {}
): Promise<RemoveKitFilesResult> {
  const result: RemoveKitFilesResult = {
    removed: [],
    keptShared: [],
    keptInNewVersion: [],
    keptMerged: [],
    failed: [],
  };
  const registry = await readRegistry();
  const kit = registry[packageName];
  if (!kit) return result;

  const others = pathsOwnedByOthers(registry, packageName);
  const keep = new Set([...(options.keep ?? [])].map(pathKey));

  for (const file of kit.files) {
    const k = pathKey(file);
    if (keep.has(k)) {
      result.keptInNewVersion.push(file);
      continue;
    }
    if (isMergedFile(file)) {
      result.keptMerged.push(file);
      continue;
    }
    const owners = others.get(k);
    if (owners && owners.length > 0) {
      result.keptShared.push({ file, owners });
      continue;
    }
    if (options.dryRun) {
      result.removed.push(file);
      continue;
    }
    try {
      await rm(expandPath(file), { force: true });
      result.removed.push(file);
    } catch (error) {
      result.failed.push({ file, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/**
 * Remove files from a previous installation (ownership-checked; see
 * {@link removeKitFiles}). Returns the removed files.
 */
export async function cleanPreviousInstall(
  packageName: string,
  options: { keep?: Iterable<string> } = {}
): Promise<string[]> {
  return (await removeKitFiles(packageName, options)).removed;
}

/**
 * List all installed kits
 */
export async function listInstalledKits(): Promise<InstalledRegistry> {
  return readRegistry();
}
