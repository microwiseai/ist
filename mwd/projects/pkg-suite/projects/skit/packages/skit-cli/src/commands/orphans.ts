/**
 * skit orphans command - find prompts/profiles not managed by any installed skit
 */

import chalk from 'chalk';
import { createInterface } from 'node:readline';
import { findOrphans, removeOrphans } from '../lib.js';

interface OrphansOptions {
  json?: boolean;
  clean?: boolean;
  force?: boolean;
  interactive?: boolean;
  dryRun?: boolean;
}

/**
 * Prompt user for confirmation via stdin
 */
function confirm(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === 'y');
    });
  });
}

/**
 * Prompt user for interactive selection via stdin
 */
function promptSelection(message: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Parse selection string like '1,3,5-7' or 'all' into indices (0-based)
 */
function parseSelection(input: string, max: number): number[] {
  if (input.toLowerCase() === 'all') {
    return Array.from({ length: max }, (_, i) => i);
  }

  const indices = new Set<number>();
  const parts = input.split(',').map((s) => s.trim());

  for (const part of parts) {
    if (part.includes('-')) {
      const [startStr, endStr] = part.split('-');
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);
      if (!isNaN(start) && !isNaN(end)) {
        for (let i = start; i <= end; i++) {
          if (i >= 1 && i <= max) {
            indices.add(i - 1);
          }
        }
      }
    } else {
      const num = parseInt(part, 10);
      if (!isNaN(num) && num >= 1 && num <= max) {
        indices.add(num - 1);
      }
    }
  }

  return [...indices].sort((a, b) => a - b);
}

/**
 * Print deletion summary
 */
function printSummary(removed: string[], prompts: string[], profiles: string[]): void {
  const promptCount = removed.filter((f) => prompts.includes(f)).length;
  const profileCount = removed.filter((f) => profiles.includes(f)).length;
  console.log(
    chalk.green(`Removed ${removed.length} file${removed.length === 1 ? '' : 's'} (${promptCount} prompt${promptCount === 1 ? '' : 's'}, ${profileCount} profile${profileCount === 1 ? '' : 's'})`)
  );
}

/**
 * Display numbered list of all orphan files
 */
function printNumberedList(allFiles: string[], prompts: string[]): void {
  console.log();
  for (let i = 0; i < allFiles.length; i++) {
    const file = allFiles[i];
    const type = prompts.includes(file) ? chalk.yellow('[prompt]') : chalk.blue('[profile]');
    console.log(`  ${chalk.dim(`${i + 1}.`)} ${file} ${type}`);
  }
  console.log();
}

/**
 * Display grouped file list (for --clean / --dry-run)
 */
function printGroupedList(prompts: string[], profiles: string[]): void {
  console.log();
  if (prompts.length > 0) {
    console.log(chalk.yellow('Prompts:'));
    for (const file of prompts) {
      console.log(`  ${chalk.dim(file)}`);
    }
    console.log();
  }
  if (profiles.length > 0) {
    console.log(chalk.yellow('Profiles:'));
    for (const file of profiles) {
      console.log(`  ${chalk.dim(file)}`);
    }
    console.log();
  }
}

/**
 * Orphans command handler
 */
export async function orphansCommand(options: OrphansOptions): Promise<void> {
  const { json = false, clean = false, force = false, interactive = false, dryRun = false } = options;

  try {
    const orphans = await findOrphans();
    const allFiles = [...orphans.prompts, ...orphans.profiles];
    const totalCount = allFiles.length;

    // JSON output mode
    if (json) {
      console.log(JSON.stringify(orphans, null, 2));
      return;
    }

    // No orphans found
    if (totalCount === 0) {
      console.log(chalk.green('No orphaned files found. All files are managed by installed skits.'));
      return;
    }

    // --dry-run: show what --clean would delete
    if (dryRun) {
      console.log(chalk.bold(`Would remove ${totalCount} orphaned file${totalCount === 1 ? '' : 's'}:`));
      printGroupedList(orphans.prompts, orphans.profiles);
      console.log(chalk.dim('(dry run - no files were deleted)'));
      return;
    }

    // --interactive: numbered selection
    if (interactive) {
      console.log(chalk.bold(`Found ${totalCount} orphaned file${totalCount === 1 ? '' : 's'}:`));
      printNumberedList(allFiles, orphans.prompts);

      const input = await promptSelection(`Select files to delete (e.g. ${chalk.cyan('1,3,5-7')} or ${chalk.cyan('all')}): `);
      if (!input) {
        console.log(chalk.dim('No selection made. Aborting.'));
        return;
      }

      const indices = parseSelection(input, totalCount);
      if (indices.length === 0) {
        console.log(chalk.dim('No valid selection. Aborting.'));
        return;
      }

      const selected = indices.map((i) => allFiles[i]);

      console.log();
      console.log(chalk.bold(`Will delete ${selected.length} file${selected.length === 1 ? '' : 's'}:`));
      for (const file of selected) {
        console.log(`  ${chalk.dim(file)}`);
      }
      console.log();

      const confirmed = await confirm(`Confirm deletion? ${chalk.dim('(y/N)')} `);
      if (!confirmed) {
        console.log(chalk.dim('Aborted.'));
        return;
      }

      const removed = await removeOrphans(selected);
      printSummary(removed, orphans.prompts, orphans.profiles);
      return;
    }

    // --clean: delete all orphans
    if (clean) {
      console.log(chalk.bold(`Found ${totalCount} orphaned file${totalCount === 1 ? '' : 's'}:`));
      printGroupedList(orphans.prompts, orphans.profiles);

      if (!force) {
        const confirmed = await confirm(`Delete all ${totalCount} orphaned file${totalCount === 1 ? '' : 's'}? ${chalk.dim('(y/N)')} `);
        if (!confirmed) {
          console.log(chalk.dim('Aborted.'));
          return;
        }
      }

      const removed = await removeOrphans(allFiles);
      printSummary(removed, orphans.prompts, orphans.profiles);
      return;
    }

    // Default: just list orphans
    console.log();
    console.log(chalk.bold(`Found ${totalCount} orphaned file${totalCount === 1 ? '' : 's'}:`));
    console.log();

    if (orphans.prompts.length > 0) {
      console.log(chalk.yellow('Prompts:'));
      for (const file of orphans.prompts) {
        console.log(`  ${chalk.dim(file)}`);
      }
      console.log();
    }

    if (orphans.profiles.length > 0) {
      console.log(chalk.yellow('Profiles:'));
      for (const file of orphans.profiles) {
        console.log(`  ${chalk.dim(file)}`);
      }
      console.log();
    }
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
