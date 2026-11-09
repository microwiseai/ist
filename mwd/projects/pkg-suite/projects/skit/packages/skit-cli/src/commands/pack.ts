import { readFile, readdir, stat, mkdir, writeFile, unlink } from 'node:fs/promises';
import { join, relative, dirname } from 'node:path';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import chalk from 'chalk';
import type { SkitManifest } from '../types/skit.js';
import { validatePromptInstallPath } from '../utils/skit-parser.js';

interface PackOptions {
  output?: string;
  dryRun?: boolean;
}

interface FileEntry {
  path: string;
  relativePath: string;
}

/**
 * Parse skit.json from current directory
 */
async function loadSkitManifest(baseDir: string): Promise<SkitManifest> {
  const manifestPath = join(baseDir, 'skit.json');

  try {
    const content = await readFile(manifestPath, 'utf-8');
    const manifest = JSON.parse(content) as SkitManifest;

    if (!manifest.name) {
      throw new Error('skit.json missing required field: name');
    }
    if (!manifest.version) {
      throw new Error('skit.json missing required field: version');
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
      throw new Error('skit.json not found in current directory');
    }
    throw error;
  }
}

/**
 * Check if a path matches any of the exclude patterns
 */
function isExcluded(filePath: string, excludePatterns: string[]): boolean {
  if (!excludePatterns || excludePatterns.length === 0) {
    return false;
  }

  for (const pattern of excludePatterns) {
    const regex = new RegExp(
      '^' + pattern.replace(/\*/g, '.*').replace(/\?/g, '.') + '$'
    );
    if (regex.test(filePath)) {
      return true;
    }
  }

  return false;
}

/**
 * Match a file path against a glob pattern
 */
function matchesPattern(filePath: string, pattern: string): boolean {
  // Order matters: escape dots first, then convert glob patterns
  const regex = new RegExp(
    '^' +
      pattern
        .replace(/\./g, '\\.')      // Escape dots first
        .replace(/\/\*\*\//g, '(/.*/|/)')  // /**/ matches zero or more path segments
        .replace(/\/\*\*/g, '(/.*)?')      // /** at end matches zero or more path segments
        .replace(/\*\*\//g, '(.*/)?')      // **/ at start matches zero or more path segments
        .replace(/\*\*/g, '.*')            // ** in middle matches anything
        .replace(/\*/g, '[^/]*')           // * matches anything except /
        .replace(/\?/g, '.') +             // ? matches single character
      '$'
  );
  return regex.test(filePath);
}

/**
 * Recursively collect files matching glob patterns
 */
async function collectFiles(
  baseDir: string,
  patterns: string[],
  excludePatterns: string[]
): Promise<FileEntry[]> {
  const files: FileEntry[] = [];

  async function walkDirectory(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const relativePath = relative(baseDir, fullPath);

      // Skip node_modules and hidden files
      if (relativePath.startsWith('node_modules/') || entry.name.startsWith('.')) {
        continue;
      }

      if (isExcluded(relativePath, excludePatterns)) {
        continue;
      }

      if (entry.isDirectory()) {
        await walkDirectory(fullPath);
      } else if (entry.isFile()) {
        for (const pattern of patterns) {
          if (matchesPattern(relativePath, pattern)) {
            files.push({ path: fullPath, relativePath });
            break;
          }
        }
      }
    }
  }

  await walkDirectory(baseDir);

  const seen = new Set<string>();
  return files.filter((file) => {
    if (seen.has(file.relativePath)) {
      return false;
    }
    seen.add(file.relativePath);
    return true;
  });
}

/**
 * Generate output filename from package name and version
 */
function getOutputFilename(manifest: SkitManifest): string {
  const sanitizedName = manifest.name.replace(/^@/, '').replace(/\//g, '-');
  return `${sanitizedName}-${manifest.version}.tgz`;
}

/**
 * Create tar.gz archive using system tar command
 */
async function createTarGz(
  files: FileEntry[],
  baseDir: string,
  outputPath: string
): Promise<void> {
  const fileListPath = join(tmpdir(), `skit-pack-${Date.now()}.txt`);
  const fileList = files.map((f) => f.relativePath).join('\n');

  try {
    await writeFile(fileListPath, fileList);

    execSync(
      `tar -czf "${outputPath}" -C "${baseDir}" -T "${fileListPath}"`,
      { stdio: 'pipe', encoding: 'utf-8' }
    );

    await unlink(fileListPath).catch(() => {});
  } catch (error) {
    await unlink(fileListPath).catch(() => {});
    throw error;
  }
}

/**
 * Pack command handler
 */
export async function packCommand(options: PackOptions): Promise<void> {
  const { output = '.', dryRun = false } = options;
  const baseDir = process.cwd();

  console.log();
  console.log(chalk.cyan('Packing skit package...'));

  try {
    console.log(chalk.dim('  Reading skit.json...'));
    const manifest = await loadSkitManifest(baseDir);
    console.log(chalk.dim(`  Package: ${manifest.name}@${manifest.version}`));

    // Validate prompt install path
    const promptPathError = validatePromptInstallPath(manifest);
    if (promptPathError) {
      throw new Error(promptPathError);
    }

    const filePatterns = manifest.files || ['**/*'];
    const excludePatterns = manifest.exclude || [];

    if (!filePatterns.includes('skit.json')) {
      filePatterns.push('skit.json');
    }

    console.log(chalk.dim(`  Collecting files...`));
    const files = await collectFiles(baseDir, filePatterns, excludePatterns);

    if (files.length === 0) {
      console.log(chalk.yellow('  No files found to pack!'));
      return;
    }

    console.log(chalk.dim(`  Found ${files.length} file(s)`));

    if (dryRun) {
      console.log();
      console.log(chalk.yellow('[dry-run] Files that would be included:'));
      for (const file of files) {
        console.log(chalk.dim(`  - ${file.relativePath}`));
      }
      console.log();

      const outputFilename = getOutputFilename(manifest);
      const outputPath = join(output, outputFilename);
      console.log(chalk.yellow(`[dry-run] Would create: ${outputPath}`));
      console.log();
    } else {
      const outputFilename = getOutputFilename(manifest);
      const outputPath = join(output, outputFilename);

      await mkdir(dirname(outputPath), { recursive: true });

      console.log(chalk.dim('  Creating archive...'));
      await createTarGz(files, baseDir, outputPath);

      console.log();
      console.log(chalk.green('✓ Package created successfully!'));
      console.log(chalk.dim(`  ${outputPath}`));
      console.log(chalk.dim(`  ${files.length} file(s) included`));
      console.log();
    }
  } catch (error) {
    console.error();
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
