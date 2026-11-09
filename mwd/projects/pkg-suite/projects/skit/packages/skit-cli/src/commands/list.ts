/**
 * skit list command - CLI wrapper for lib.listSkits
 */

import chalk from 'chalk';
import { listSkits } from '../lib.js';

interface ListOptions {
  json?: boolean;
}

/**
 * List command handler - thin wrapper around lib.listSkits
 */
export async function listCommand(options: ListOptions): Promise<void> {
  const { json = false } = options;

  try {
    const registry = await listSkits();
    const entries = Object.entries(registry);

    if (json) {
      console.log(JSON.stringify(registry, null, 2));
      return;
    }

    if (entries.length === 0) {
      console.log(chalk.dim('No kits installed'));
      console.log(chalk.dim('Use `skit install <package>` to install a kit'));
      return;
    }

    console.log();
    console.log(chalk.bold('Installed kits:'));
    console.log();

    // Calculate column widths
    const maxNameLen = Math.max(...entries.map(([name]) => name.length), 10);

    for (const [name, kit] of entries) {
      const version = chalk.cyan(`v${kit.version}`);
      const fileCount = chalk.dim(`(${kit.files.length} file${kit.files.length === 1 ? '' : 's'})`);
      const paddedName = name.padEnd(maxNameLen + 2);

      console.log(`  ${paddedName} ${version}  ${fileCount}`);
    }

    console.log();
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
