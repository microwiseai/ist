/**
 * Hook installer for skit
 *
 * Installs chook, dhook, phook components
 */

import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import chalk from 'chalk';
import type { SkitHook, HookType } from '../types/skit.js';

/**
 * Hook install paths by type
 */
const HOOK_INSTALL_PATHS: Record<HookType, string> = {
  chook: '~/.chook/hooks/',
  dhook: '~/.dhook/hooks/',
  phook: '~/.phook/hooks/',
};

/**
 * Expand ~ to home directory
 */
function expandPath(path: string): string {
  if (path.startsWith('~/')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

export interface HookInstallOptions {
  verbose?: boolean;
  dryRun?: boolean;
}

export interface HookInstallResult {
  hook: SkitHook;
  success: boolean;
  targetPath: string;
  error?: string;
}

/**
 * Install a single hook
 */
async function installHook(
  hook: SkitHook,
  sourceDir: string,
  options: HookInstallOptions
): Promise<HookInstallResult> {
  const { verbose = false, dryRun = false } = options;

  const basePath = HOOK_INSTALL_PATHS[hook.type];
  const targetDir = expandPath(join(basePath, hook.name));
  const sourceHookDir = join(sourceDir, hook.file);

  try {
    if (!dryRun) {
      // Create target directory
      await mkdir(targetDir, { recursive: true });

      // Copy hook directory
      await cp(sourceHookDir, targetDir, { recursive: true });

      // TODO: Register hook with corresponding CLI
      // For chook: chook register <name>
      // For dhook: dhook register <name>
      // For phook: phook register <name>
      // Currently these commands don't exist, so we just copy files
    }

    return {
      hook,
      success: true,
      targetPath: targetDir,
    };
  } catch (error) {
    return {
      hook,
      success: false,
      targetPath: targetDir,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Install all hooks from a skit package
 */
export async function installHooks(
  hooks: SkitHook[],
  sourceDir: string,
  options: HookInstallOptions
): Promise<HookInstallResult[]> {
  const { verbose = false, dryRun = false } = options;

  if (hooks.length === 0) {
    return [];
  }

  console.log(chalk.dim(`  Installing ${hooks.length} hook${hooks.length === 1 ? '' : 's'}...`));

  const results: HookInstallResult[] = [];

  for (const hook of hooks) {
    if (verbose) {
      console.log(chalk.dim(`    → ${hook.name} (${hook.type})`));
    }

    if (dryRun) {
      const basePath = HOOK_INSTALL_PATHS[hook.type];
      console.log(chalk.yellow(`    [dry-run] Would install ${hook.name} to ${basePath}${hook.name}/`));
      results.push({
        hook,
        success: true,
        targetPath: expandPath(join(basePath, hook.name)),
      });
    } else {
      const result = await installHook(hook, sourceDir, options);
      results.push(result);

      if (result.success) {
        console.log(chalk.green(`    ✓ ${hook.name}`), chalk.dim(`(${hook.type})`));
      } else {
        console.log(chalk.red(`    ✗ ${hook.name}: ${result.error}`));
      }
    }
  }

  return results;
}
