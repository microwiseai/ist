/**
 * Profile permission overlays.
 *
 * A paid add-on kit (e.g. @ist/smon-kit) can declare `profilePermissions` in its
 * skit.json to grant `allowedTools` entries to a profile shipped by a DIFFERENT
 * (typically free) base kit — for example re-granting `Bash(smon:*)` to the
 * `tda-manager` profile that @ist/tda-kit-free intentionally ships without it.
 *
 * On install we union the declared entries into the installed profile's YAML
 * front-matter `allowedTools:` list; on uninstall we remove exactly what we added
 * (the applied set is recorded in the installed-kits registry so removal never
 * touches permissions the base profile legitimately owns).
 *
 * Front-matter is edited textually (no YAML dependency) so existing formatting,
 * comments and key ordering are preserved. Only the `allowedTools:` list block is
 * touched.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expandPath } from './installed-registry.js';
import {
  DEFAULT_INSTALL_PATHS,
  type ProfilePermissions,
  type SkitManifest,
} from '../types/skit.js';

/** Map of profileName -> allowedTools entries actually applied (for reversal). */
export type AppliedProfileGrants = Record<string, string[]>;

const LIST_ITEM_RE = /^(\s*)-\s+(.*\S)\s*$/;
const ALLOWED_TOOLS_KEY_RE = /^allowedTools:\s*$/;

interface FrontmatterBounds {
  /** first line index inside front-matter (after opening `---`) */
  start: number;
  /** line index of the closing `---` */
  end: number;
}

/**
 * Locate the YAML front-matter block. Returns null when the file does not open
 * with a `---` fence (no front-matter to edit).
 */
function findFrontmatter(lines: string[]): FrontmatterBounds | null {
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return { start: 1, end: i };
  }
  return null;
}

interface AllowedToolsBlock {
  /** line index of the `allowedTools:` key, or -1 if absent */
  keyIdx: number;
  /** existing list items with their line index, indentation and raw value */
  items: Array<{ index: number; indent: string; value: string }>;
}

function findAllowedToolsBlock(lines: string[], fm: FrontmatterBounds): AllowedToolsBlock {
  let keyIdx = -1;
  for (let i = fm.start; i < fm.end; i++) {
    if (ALLOWED_TOOLS_KEY_RE.test(lines[i])) {
      keyIdx = i;
      break;
    }
  }
  const items: AllowedToolsBlock['items'] = [];
  if (keyIdx === -1) return { keyIdx, items };
  for (let i = keyIdx + 1; i < fm.end; i++) {
    const m = lines[i].match(LIST_ITEM_RE);
    if (!m) break; // YAML list items are contiguous; first non-item ends the block
    items.push({ index: i, indent: m[1], value: m[2] });
  }
  return { keyIdx, items };
}

/**
 * Union `tools` into a profile's `allowedTools` front-matter list.
 * Returns the (possibly unchanged) content and the subset actually added.
 */
export function addToolsToProfile(
  content: string,
  tools: string[]
): { content: string; added: string[] } {
  const lines = content.split('\n');
  const fm = findFrontmatter(lines);
  if (!fm) return { content, added: [] };

  const { keyIdx, items } = findAllowedToolsBlock(lines, fm);
  const existing = new Set(items.map((it) => it.value));
  const toAdd = tools.filter((t) => !existing.has(t));
  if (toAdd.length === 0) return { content, added: [] };

  if (keyIdx === -1) {
    // No allowedTools key yet — insert a fresh block just before the closing `---`.
    const block = ['allowedTools:', ...toAdd.map((t) => `  - ${t}`)];
    lines.splice(fm.end, 0, ...block);
    return { content: lines.join('\n'), added: toAdd };
  }

  const indent = items.length > 0 ? items[0].indent : '  ';
  const insertAt = items.length > 0 ? items[items.length - 1].index + 1 : keyIdx + 1;
  const newLines = toAdd.map((t) => `${indent}- ${t}`);
  lines.splice(insertAt, 0, ...newLines);
  return { content: lines.join('\n'), added: toAdd };
}

/**
 * Remove `tools` from a profile's `allowedTools` front-matter list.
 * Returns the (possibly unchanged) content and the subset actually removed.
 */
export function removeToolsFromProfile(
  content: string,
  tools: string[]
): { content: string; removed: string[] } {
  const lines = content.split('\n');
  const fm = findFrontmatter(lines);
  if (!fm) return { content, removed: [] };

  const { keyIdx, items } = findAllowedToolsBlock(lines, fm);
  if (keyIdx === -1) return { content, removed: [] };

  const target = new Set(tools);
  const removeIdx = new Set(items.filter((it) => target.has(it.value)).map((it) => it.index));
  if (removeIdx.size === 0) return { content, removed: [] };

  const removed = items.filter((it) => target.has(it.value)).map((it) => it.value);
  const out = lines.filter((_, i) => !removeIdx.has(i));
  return { content: out.join('\n'), removed };
}

interface OverlayOptions {
  dryRun?: boolean;
  onProgress?: (message: string) => void;
}

/** Resolve the directory the base kit installs profiles into. */
function resolveProfilesDir(installProfiles?: string): string {
  return expandPath(installProfiles ?? DEFAULT_INSTALL_PATHS.profiles);
}

/**
 * Apply a manifest's `profilePermissions` to the installed profiles.
 * Returns the grants actually applied (profile -> added tools), for later reversal.
 */
export async function applyProfilePermissions(
  manifest: SkitManifest,
  options: OverlayOptions = {}
): Promise<AppliedProfileGrants> {
  const { dryRun = false, onProgress } = options;
  const grants = manifest.profilePermissions;
  if (!grants || Object.keys(grants).length === 0) return {};

  const profilesDir = resolveProfilesDir(manifest.install?.profiles);
  const applied: AppliedProfileGrants = {};

  for (const [profile, tools] of Object.entries(grants)) {
    const file = join(profilesDir, `${profile}.md`);
    let content: string;
    try {
      content = await readFile(file, 'utf-8');
    } catch {
      onProgress?.(
        `  profile '${profile}' not found at ${file} — skipping permission overlay ` +
          `(install its base kit first)`
      );
      continue;
    }
    const { content: next, added } = addToolsToProfile(content, tools);
    if (added.length === 0) continue;
    if (!dryRun) await writeFile(file, next, 'utf-8');
    applied[profile] = added;
    onProgress?.(`  granted [${added.join(', ')}] to profile '${profile}'`);
  }

  return applied;
}

/**
 * Reverse previously-applied profile permission grants (on uninstall).
 * `grants` is the recorded profile -> tools map from the registry.
 */
export async function removeProfilePermissions(
  grants: ProfilePermissions,
  options: OverlayOptions & { installProfiles?: string } = {}
): Promise<AppliedProfileGrants> {
  const { dryRun = false, onProgress, installProfiles } = options;
  if (!grants || Object.keys(grants).length === 0) return {};

  const profilesDir = resolveProfilesDir(installProfiles);
  const removedAll: AppliedProfileGrants = {};

  for (const [profile, tools] of Object.entries(grants)) {
    const file = join(profilesDir, `${profile}.md`);
    let content: string;
    try {
      content = await readFile(file, 'utf-8');
    } catch {
      continue; // base profile already gone — nothing to revert
    }
    const { content: next, removed } = removeToolsFromProfile(content, tools);
    if (removed.length === 0) continue;
    if (!dryRun) await writeFile(file, next, 'utf-8');
    removedAll[profile] = removed;
    onProgress?.(`  revoked [${removed.join(', ')}] from profile '${profile}'`);
  }

  return removedAll;
}
