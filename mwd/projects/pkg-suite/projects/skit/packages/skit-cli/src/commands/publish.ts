import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';
import { readManifestPolicy } from '../types/skit.js';

interface PublishOptions {
  bump?: string;
  dryRun?: boolean;
  verbose?: boolean;
}

interface SkitJson {
  name: string;
  version: string;
  description?: string;
  org?: string;
  gitlab_group?: string;
  gitlab_url?: string;
  /** glpkg-managed namespace; `glpkg.policy` = install-condition policy (G2). */
  glpkg?: { policy?: string };
}

/**
 * Read and parse skit.json from current directory
 */
async function readSkitJson(): Promise<SkitJson> {
  const skitJsonPath = join(process.cwd(), 'skit.json');

  try {
    const content = await readFile(skitJsonPath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('skit.json not found in current directory');
    }
    throw new Error(`Failed to read skit.json: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Check if skit.json exists in the current directory
 */
async function checkSkitJson(): Promise<void> {
  const skitJsonPath = join(process.cwd(), 'skit.json');

  try {
    await access(skitJsonPath);
  } catch {
    throw new Error('skit.json not found in current directory');
  }
}

/**
 * Execute glpkg publish with streaming output
 *
 * Migrated from the legacy `gitlab-publish` tool to `glpkg`.
 * Mapping:
 *   gitlab-publish --generic skit.json   ->  glpkg publish --generic --manifest skit.json
 * Note: glpkg's `publish` subcommand has no `--verbose` flag, so the
 * verbose option only affects skit's own console output (see publishCommand).
 */
async function executePublish(options: PublishOptions): Promise<void> {
  const args = ['publish', '--generic', '--manifest', 'skit.json'];

  if (options.bump) {
    args.push('--bump', options.bump);
  }

  if (options.dryRun) {
    args.push('--dry-run');
  }

  return new Promise((resolve, reject) => {
    const child = spawn('glpkg', args, {
      stdio: 'inherit',
      shell: true,
    });

    child.on('error', (error) => {
      reject(new Error(`Failed to execute glpkg: ${error.message}`));
    });

    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`glpkg publish exited with code ${code}`));
      }
    });
  });
}


/**
 * Publish command handler
 */
export async function publishCommand(options: PublishOptions): Promise<void> {
  const { verbose = false, dryRun = false, bump } = options;

  console.log();
  console.log(chalk.cyan('Publishing skit package...'));

  try {
    if (verbose) {
      console.log(chalk.dim('  Checking for skit.json...'));
    }
    await checkSkitJson();

    if (verbose) {
      console.log(chalk.green('  ✓ Found skit.json'));
    }

    // Policy propagation (G2): the named install-condition travels to the registry
    // inside the manifest (glpkg reads `glpkg.policy`, convention f7a5c3f). Validate
    // the name here (fail-fast) so a malformed policy aborts before delegating.
    // Server remains the authority that resolves policyRef → real conditions.
    const skitJson = await readSkitJson();
    const policyRef = readManifestPolicy(skitJson); // throws on malformed
    if (policyRef && (verbose || dryRun)) {
      console.log(chalk.dim(`  glpkg.policy: ${policyRef} (declared; server resolves at install)`));
    }

    if (dryRun) {
      console.log(chalk.yellow('  [dry-run] Would publish with options:'));
      if (bump) {
        console.log(chalk.dim(`    --bump ${bump}`));
      }
      console.log(chalk.dim('    --generic --manifest skit.json'));
      console.log();
    } else {
      if (verbose) {
        console.log(chalk.dim(`  Running glpkg publish...`));
        if (bump) {
          console.log(chalk.dim(`    Bump type: ${bump}`));
        }
      }
      console.log();

      await executePublish(options);

      console.log();
      console.log(chalk.green('✓ Package published to GitLab!'));
      console.log();
    }
  } catch (error) {
    console.error();
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
