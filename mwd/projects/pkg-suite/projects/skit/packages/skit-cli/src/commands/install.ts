/**
 * skit install command - CLI wrapper for lib.installSkit
 */

import chalk from 'chalk';
import { createInterface } from 'node:readline/promises';
import { installSkit, type InstallSkitResult } from '../lib.js';
import {
  DEFAULT_INSTALL_PATHS,
  PERMISSION_PACKS_PATH,
  type InstallSummary,
  type SkitManifest,
} from '../types/skit.js';
import {
  formatDepPlan,
  parseDepsMode,
  type DepPlanEntry,
  type DepsMode,
} from '../utils/dep-plan.js';

export interface InstallOptions {
  verbose?: boolean;
  dryRun?: boolean;
  group?: string;
  source?: string;
  /** `--deps <mode>` string, or `false` from `--no-deps` */
  deps?: string | boolean;
  /** `--skip-dep <name>` (repeatable) */
  skipDep?: string[];
  /** `--yes`: never prompt on risky dep changes */
  yes?: boolean;
}

/** Commander collector for repeatable `--skip-dep`. */
export function collectSkipDep(value: string, previous: string[] = []): string[] {
  return [...previous, ...value.split(',').map((v) => v.trim()).filter(Boolean)];
}

/** Map the CLI `--deps` / `--no-deps` value to a mode (undefined = lib default). */
export function resolveCliDepsMode(deps: string | boolean | undefined): DepsMode | undefined {
  if (deps === false) return 'none';
  if (deps === undefined || deps === true) return undefined;
  return parseDepsMode(deps);
}

/** Print the dependency plan with light coloring. */
function printDepPlan(plan: DepPlanEntry[], mode: DepsMode): void {
  for (const line of formatDepPlan(plan, mode)) {
    const t = line.trimStart();
    if (t.startsWith('⚠') || t.startsWith('~')) console.log(chalk.yellow(line));
    else if (t.startsWith('+')) console.log(chalk.green(line));
    else if (t.startsWith('=') || t.startsWith('-')) console.log(chalk.dim(line));
    else console.log(chalk.bold(line));
  }
}

/** TTY y/N prompt for a risky change; default N keeps the installed version. */
async function confirmRiskyChange(entry: DepPlanEntry): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      chalk.yellow(`  Replace ${entry.name} ${entry.installed} with ${entry.range}? [y/N] `)
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Print installation summary
 */
function printSummary(summary: InstallSummary, verbose: boolean): void {
  console.log();
  console.log(chalk.bold(`Installed ${summary.packageName}@${summary.version}`));
  console.log();

  if (summary.failCount > 0) {
    console.log(chalk.red(`  ${summary.failCount} component(s) failed to install`));
  }

  if (verbose || summary.failCount > 0) {
    for (const result of summary.results) {
      const icon = result.success ? chalk.green('✓') : chalk.red('✗');
      const status = result.success
        ? chalk.dim(`→ ${result.targetPath}`)
        : chalk.red(result.error || 'Unknown error');
      console.log(`  ${icon} ${result.component.name} ${status}`);
    }
  } else {
    console.log(chalk.green(`  ✓ ${summary.successCount} component(s) installed`));

    // Group by type
    const byType = new Map<string, number>();
    for (const result of summary.results) {
      if (result.success) {
        byType.set(result.type, (byType.get(result.type) || 0) + 1);
      }
    }

    for (const [type, count] of byType) {
      console.log(chalk.dim(`    ${count} ${type}`));
    }
  }

  console.log();
}

/**
 * Print dry-run preview
 */
function printDryRunPreview(manifest: SkitManifest): void {
  console.log(chalk.yellow(`  [dry-run] Would install ${manifest.name}@${manifest.version} components:`));

  // Show CLIs
  if (manifest.components.clis && manifest.components.clis.length > 0) {
    console.log(chalk.dim(`    clis:`));
    for (const cli of manifest.components.clis) {
      console.log(chalk.dim(`      - ${cli.name} (${cli.package})`));
    }
  }

  // Show file-based components
  const fileComponentTypes = ['profiles', 'prompts', 'states'] as const;
  for (const type of fileComponentTypes) {
    const components = manifest.components[type];
    if (components && components.length > 0) {
      const targetDir = manifest.install?.[type] || DEFAULT_INSTALL_PATHS[type];
      console.log(chalk.dim(`    ${type} → ${targetDir}`));
      for (const c of components) {
        console.log(chalk.dim(`      - ${c.name}`));
      }
    }
  }

  // Show packs
  if (manifest.components.packs && manifest.components.packs.length > 0) {
    console.log(chalk.dim(`    packs → ${PERMISSION_PACKS_PATH} (merge)`));
    for (const c of manifest.components.packs) {
      console.log(chalk.dim(`      - ${c.name}`));
    }
  }

  // Show hooks
  if (manifest.components.hooks && manifest.components.hooks.length > 0) {
    console.log(chalk.dim(`    hooks:`));
    for (const h of manifest.components.hooks) {
      console.log(chalk.dim(`      - ${h.name} (${h.type}) → ~/.${h.type}/hooks/${h.name}/`));
    }
  }
  console.log();
}

/**
 * Install command handler - thin wrapper around lib.installSkit
 */
export async function installCommand(
  packageName: string,
  options: InstallOptions
): Promise<void> {
  const { verbose = false, dryRun = false, group } = options;

  // Validate --source enum (glpkg FROZEN contract: gitlab | proxy)
  let source: 'gitlab' | 'proxy' | undefined;
  if (options.source !== undefined) {
    if (options.source !== 'gitlab' && options.source !== 'proxy') {
      console.error();
      console.error(chalk.red('Error:'), `Invalid --source '${options.source}' (expected 'gitlab' or 'proxy')`);
      process.exitCode = 1;
      return;
    }
    source = options.source;
  }

  let deps: DepsMode | undefined;
  try {
    deps = resolveCliDepsMode(options.deps);
  } catch (error) {
    console.error();
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const skipDeps = options.skipDep ?? [];
  // y/N only for an interactive terminal; non-TTY / --yes => warn only.
  const interactive = !options.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  console.log();
  console.log(chalk.cyan(`Installing ${packageName}...`));

  const onProgress = (message: string) => {
    // '⚠' lines (dep route retry, no-downgrade, shared path, pip) are ALWAYS
    // printed — a route switch or a kept/overwritten file must never be silent
    // (ADR 0002/0003).
    if (message.startsWith('⚠')) console.log(chalk.yellow(`  ${message}`));
    else if (verbose) console.log(chalk.dim(`  ${message}`));
  };

  if (dryRun) {
    // Fetches a remote/.tgz kit into staging (removed afterwards) to read its
    // manifest; installs nothing. Registry is consulted for newer-in-range.
    let plan: { entries: DepPlanEntry[]; mode: DepsMode } | undefined;
    const result = await installSkit(packageName, {
      dryRun: true,
      group,
      source,
      deps,
      skipDeps,
      checkNewerInRange: true,
      onDepPlan: (entries, mode) => {
        plan = { entries, mode };
      },
      onProgress,
    });
    if (!result.success || !result.manifest) {
      console.error(chalk.red('Error:'), result.error);
      process.exitCode = 1;
      return;
    }
    printDryRunPreview(result.manifest);
    if (plan) {
      printDepPlan(plan.entries, plan.mode);
      console.log();
    }
    return;
  }

  // Use lib function with progress callback
  const result: InstallSkitResult = await installSkit(packageName, {
    dryRun,
    group,
    source,
    deps,
    skipDeps,
    onDepPlan: (entries, mode) => {
      printDepPlan(entries, mode);
      console.log();
    },
    confirmChange: interactive ? confirmRiskyChange : undefined,
    onProgress,
  });

  // When a per-component summary exists, ALWAYS render it — even on success:false.
  // The summary lists each failed component with its real error (e.g. the EACCES
  // message from a root-owned ~/.ist), so printing it here is what surfaces the
  // true cause. Previously an early `if (!result.success)` return printed the
  // generic `Error: <result.error>` (often `undefined`) and discarded the summary.
  // The `Error:` path below is now reserved for failures that produced NO summary
  // (download / parse / connectivity), where result.error carries the whole story.
  if (result.summary) {
    printSummary(result.summary, verbose);
    if (result.summary.failCount > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (!result.success) {
    console.error();
    console.error(chalk.red('Error:'), result.error);
    process.exitCode = 1;
    return;
  }

  console.log();
  console.log(chalk.bold(`Installed ${result.packageName}@${result.version}`));
  console.log();
}
