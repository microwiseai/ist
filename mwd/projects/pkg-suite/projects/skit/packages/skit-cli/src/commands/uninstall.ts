/**
 * skit uninstall command - uninstall a kit
 */

import chalk from 'chalk';
import {
  getInstalledKit,
  unregisterKit,
  removeKitFiles,
} from '../utils/installed-registry.js';
import { removeProfilePermissions } from '../utils/profile-permissions.js';

interface UninstallOptions {
  verbose?: boolean;
  dryRun?: boolean;
}

/**
 * Uninstall command handler
 */
export async function uninstallCommand(
  packageName: string,
  options: UninstallOptions
): Promise<void> {
  const { verbose = false, dryRun = false } = options;

  console.log();
  console.log(chalk.cyan(`Uninstalling ${packageName}...`));

  try {
    // Get installed kit info
    const kit = await getInstalledKit(packageName);

    if (!kit) {
      console.log();
      console.log(chalk.yellow(`Package ${packageName} is not installed`));
      console.log(chalk.dim('Use `skit list` to see installed packages'));
      console.log();
      return;
    }

    // Show what will be removed
    if (dryRun) {
      console.log(chalk.yellow('  [dry-run] Would remove:'));
    } else {
      console.log(chalk.dim('  Removing files...'));
    }

    // Revert profile permission overlays this kit applied on install.
    if (kit.profileGrants && Object.keys(kit.profileGrants).length > 0) {
      const reverted = await removeProfilePermissions(kit.profileGrants, { dryRun });
      if (verbose || dryRun) {
        for (const [profile, tools] of Object.entries(reverted)) {
          console.log(chalk.dim(`    - revoked [${tools.join(', ')}] from profile '${profile}'`));
        }
      }
    }

    // Ownership-checked removal (shared with the lib path): a file another
    // installed kit also records is kept; permission-packs.json is never deleted.
    const cleaned = await removeKitFiles(packageName, { dryRun });
    const successCount = cleaned.removed.length;
    const failCount = cleaned.failed.length;
    if (verbose || dryRun) {
      for (const file of cleaned.removed) console.log(chalk.dim(`    - ${file}`));
      for (const { file, error } of cleaned.failed) console.log(chalk.red(`    ✗ ${file}: ${error}`));
      if (cleaned.keptMerged.length > 0) {
        console.log(chalk.dim(`    - (pack entries in permission-packs.json)`));
      }
    }
    for (const { file, owners } of cleaned.keptShared) {
      console.log(chalk.yellow(`    = kept ${file} (still installed by ${owners.join(', ')})`));
    }

    // Update registry
    if (!dryRun) {
      await unregisterKit(packageName);
    }

    // Summary
    console.log();
    if (dryRun) {
      console.log(chalk.yellow(`[dry-run] Would uninstall ${packageName}@${kit.version}`));
    } else {
      console.log(chalk.bold(`Uninstalled ${packageName}@${kit.version}`));
      console.log(chalk.green(`  ✓ ${successCount} file(s) removed`));
      if (failCount > 0) {
        console.log(chalk.red(`  ✗ ${failCount} file(s) failed`));
      }
    }
    console.log();
  } catch (error) {
    console.error();
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
