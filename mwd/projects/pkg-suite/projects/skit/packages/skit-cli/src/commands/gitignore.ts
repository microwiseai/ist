import { access, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import chalk from 'chalk';

const DEFAULT_GITIGNORE = `# skit build artifacts
*.tgz

# Node (if applicable)
node_modules/
`;

interface GitignoreOptions {
  force?: boolean;
}

/**
 * Add or create .gitignore with skit defaults
 */
export async function gitignoreCommand(options: GitignoreOptions): Promise<void> {
  const { force = false } = options;
  const gitignorePath = join(process.cwd(), '.gitignore');

  console.log();

  try {
    // Check if .gitignore exists
    let existingContent = '';
    let exists = false;

    try {
      await access(gitignorePath);
      exists = true;
      existingContent = await readFile(gitignorePath, 'utf-8');
    } catch {
      // File doesn't exist
    }

    if (exists && !force) {
      // Append missing entries
      const lines = existingContent.split('\n');
      const toAdd: string[] = [];

      if (!lines.some(l => l.trim() === '*.tgz')) {
        toAdd.push('*.tgz');
      }
      if (!lines.some(l => l.trim() === 'node_modules/')) {
        toAdd.push('node_modules/');
      }

      if (toAdd.length === 0) {
        console.log(chalk.dim('.gitignore already has skit entries'));
        return;
      }

      const newContent = existingContent.trimEnd() + '\n\n# skit\n' + toAdd.join('\n') + '\n';
      await writeFile(gitignorePath, newContent);
      console.log(chalk.green('✓ Updated .gitignore'));
      console.log(chalk.dim(`  Added: ${toAdd.join(', ')}`));
    } else {
      // Create new or overwrite
      await writeFile(gitignorePath, DEFAULT_GITIGNORE);
      console.log(chalk.green('✓ Created .gitignore'));
    }
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
