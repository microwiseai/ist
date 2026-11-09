import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkitManifest } from '../types/skit.js';

/**
 * Valid prompt install path patterns.
 * Prompts must be installed to a scoped directory, not the root prompts dir.
 */
const VALID_PROMPT_PATH_PATTERNS = [
  /^~\/\.ist\/prompts\/global\/?$/,
  /^~\/\.ist\/prompts\/profiles\/[^/]+\/?$/,
  /^~\/\.ist\/prompts\/sessions\/[^/]+\/?$/,
];

/**
 * Validate that the prompt install path is a valid scoped directory.
 * Returns null if valid, or an error message string if invalid.
 */
export function validatePromptInstallPath(manifest: SkitManifest): string | null {
  const hasPrompts = manifest.components.prompts && manifest.components.prompts.length > 0;
  if (!hasPrompts) return null;

  const promptPath = manifest.install?.prompts;

  if (!promptPath) {
    return [
      'Missing install.prompts path for package with prompt components.',
      'Prompts must be installed to a scoped directory:',
      '  - ~/.ist/prompts/global/          (visible to all sessions)',
      '  - ~/.ist/prompts/profiles/<name>/  (visible to specific profile)',
      '  - ~/.ist/prompts/sessions/<name>/  (visible to specific session)',
      '',
      "Hint: Add install.prompts: '~/.ist/prompts/global/' to skit.json",
    ].join('\n');
  }

  const isValid = VALID_PROMPT_PATH_PATTERNS.some((pattern) => pattern.test(promptPath));
  if (!isValid) {
    return [
      `Invalid prompt install path: ${promptPath}`,
      'Prompts must be installed to a scoped directory:',
      '  - ~/.ist/prompts/global/          (visible to all sessions)',
      '  - ~/.ist/prompts/profiles/<name>/  (visible to specific profile)',
      '  - ~/.ist/prompts/sessions/<name>/  (visible to specific session)',
      '',
      "Hint: Change install.prompts to '~/.ist/prompts/global/' in skit.json",
    ].join('\n');
  }

  return null;
}

/**
 * Parse skit.json from a staging directory
 */
export async function parseSkitManifest(stagingDir: string): Promise<SkitManifest> {
  const manifestPath = join(stagingDir, 'skit.json');

  try {
    const content = await readFile(manifestPath, 'utf-8');
    const manifest = JSON.parse(content) as SkitManifest;

    // Validate required fields
    if (!manifest.name) {
      throw new Error('skit.json missing required field: name');
    }
    if (!manifest.version) {
      throw new Error('skit.json missing required field: version');
    }
    if (!manifest.components) {
      throw new Error('skit.json missing required field: components');
    }
    if (manifest.type !== 'skit') {
      throw new Error(`Invalid package type: ${manifest.type}. Expected "skit"`);
    }

    return manifest;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in skit.json: ${error.message}`);
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`skit.json not found in ${stagingDir}`);
    }
    throw error;
  }
}

/**
 * Count total components in a manifest
 */
export function countComponents(manifest: SkitManifest): number {
  const { components } = manifest;
  let count = 0;

  if (components.clis) count += components.clis.length;
  if (components.profiles) count += components.profiles.length;
  if (components.prompts) count += components.prompts.length;
  if (components.packs) count += components.packs.length;

  return count;
}
