// NOTE: no `#!/usr/bin/env node` shebang here — the esbuild bundle
// (scripts/build.mjs) injects the shebang via its banner. Keeping one in the
// source too would produce a DOUBLE shebang in dist/index.js (line 2 shebang =
// SyntaxError). The banner is the single source of the hashbang.
import { Command } from 'commander';
import { installCommand, collectSkipDep } from './commands/install.js';
import { packCommand } from './commands/pack.js';
import { infoCommand } from './commands/info.js';
import { publishCommand } from './commands/publish.js';
import { listCommand } from './commands/list.js';
import { uninstallCommand } from './commands/uninstall.js';
import { browseCommand } from './commands/browse.js';
import { gitignoreCommand } from './commands/gitignore.js';
import { orphansCommand } from './commands/orphans.js';
import { promptListCommand, promptShowCommand } from './commands/prompt.js';

// Version is injected at bundle time by esbuild's `define` (scripts/build.mjs),
// replacing a runtime `require('../package.json')` read so the bundle carries no
// filesystem dependency. The `typeof` guard keeps non-bundled contexts (tsc /
// vitest, where the define is absent) from throwing a ReferenceError.
declare const __SKIT_VERSION__: string;
const version = typeof __SKIT_VERSION__ !== 'undefined' ? __SKIT_VERSION__ : '0.0.0-dev';

const program = new Command();

program
  .name('skit')
  .description('CLI for managing skit packages (Session Kit)')
  .version(version);

program
  .command('install <package>')
  .alias('i')
  .description('Install a skit package')
  .option('-v, --verbose', 'Show detailed output')
  .option('--dry-run', 'Show components + global dep plan without installing (remote kits are fetched to staging)')
  .option('--group <name>', 'GitLab group override (normally auto-resolved by glpkg discovery)')
  .option('--source <source>', 'Registry source: gitlab | proxy')
  .option(
    '--deps <mode>',
    'Global deps (dependencies.npm + components.clis): satisfied (default, keep in-range installs) | missing (keep any installed) | all (reinstall all) | none'
  )
  .option('--no-deps', 'Install no global deps (= --deps none)')
  .option('--skip-dep <name>', 'Exclude a dep by npm or CLI name (repeatable, comma-separated ok)', collectSkipDep)
  .option('-y, --yes', 'Do not prompt before downgrade / prerelease→stable dep changes')
  .action(installCommand);

program
  .command('pack')
  .description('Pack current directory into a .tgz skit package')
  .option('-o, --output <dir>', 'Output directory', '.')
  .option('--dry-run', 'Show files that would be included without creating archive')
  .action(packCommand);

program
  .command('info')
  .description('Display information about the current skit package')
  .option('--json', 'Output as JSON')
  .action(infoCommand);

program
  .command('publish')
  .alias('p')
  .description('Publish skit package to GitLab')
  .option('--bump <type>', 'Bump version (patch, minor, major)')
  .option('--dry-run', 'Test publish without actually publishing')
  .option('-v, --verbose', 'Show detailed output')
  .action(publishCommand);

program
  .command('list')
  .alias('ls')
  .description('List installed skit packages')
  .option('--json', 'Output as JSON')
  .action(listCommand);

program
  .command('uninstall <package>')
  .alias('rm')
  .description('Uninstall a skit package')
  .option('-v, --verbose', 'Show detailed output')
  .option('--dry-run', 'Show what would be removed without removing')
  .action(uninstallCommand);

program
  .command('browse <group>')
  .description('Browse a GitLab group\'s skit packages (e.g., skit browse microwiseai --scope @ist)')
  .option('--scope <scope>', 'Filter to a scope, e.g. @ist (exact, via the generic scope__ prefix)')
  .option('--host <host>', 'GitLab host override (else IST_GITLAB_HOST / skit config / gitlab.com)')
  .option('--json', 'Output as JSON')
  .action(browseCommand);

program
  .command('gitignore')
  .description('Create or update .gitignore with skit defaults')
  .option('-f, --force', 'Overwrite existing .gitignore')
  .action(gitignoreCommand);

// Prompt subcommand group
const promptCmd = program
  .command('prompt')
  .description('Kit-aware prompt management');

promptCmd
  .command('list')
  .alias('ls')
  .description('List prompts grouped by kit')
  .option('--json', 'Output as JSON')
  .option('-a, --all', 'Show all scopes (global + profile) and unmanaged')
  .option('-p, --profile <name>', 'Show prompts for a specific profile')
  .action(promptListCommand);

promptCmd
  .command('show <name>')
  .description('Show prompt content')
  .option('--raw', 'Output raw content without kit header')
  .option('-p, --profile <name>', 'Show from a specific profile scope')
  .action(promptShowCommand);

program
  .command('orphans')
  .description('Find prompts and profiles not managed by any installed skit')
  .option('--json', 'Output as JSON')
  .option('--clean', 'Delete all orphaned files')
  .option('--force', 'Skip confirmation prompt (use with --clean)')
  .option('-i, --interactive', 'Interactively select files to delete')
  .option('--dry-run', 'Show what would be deleted without deleting')
  .action(orphansCommand);

program.parse();
