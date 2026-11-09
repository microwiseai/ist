import chalk from 'chalk';
import { parseSkitManifest } from '../utils/skit-parser.js';
import { DEFAULT_INSTALL_PATHS, PERMISSION_PACKS_PATH } from '../types/skit.js';

interface InfoOptions {
  json?: boolean;
}

/**
 * Info command handler
 */
export async function infoCommand(options: InfoOptions): Promise<void> {
  const { json = false } = options;

  try {
    const manifest = await parseSkitManifest(process.cwd());

    if (json) {
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }

    console.log();
    console.log(
      chalk.bold(`${manifest.name} ${chalk.cyan(`v${manifest.version}`)}`)
    );

    if (manifest.description) {
      console.log(chalk.dim(`   ${manifest.description}`));
    }

    console.log();

    const componentTypes = ['profiles', 'prompts', 'packs'] as const;
    const hasComponents = componentTypes.some(
      (type) => manifest.components[type] && manifest.components[type]!.length > 0
    );

    if (hasComponents) {
      console.log(chalk.bold('Components:'));

      for (const type of componentTypes) {
        const components = manifest.components[type];
        if (!components || components.length === 0) continue;

        console.log(chalk.cyan(`  ${type} (${components.length})`));

        const maxShow = 7;
        const componentsToShow = components.slice(0, maxShow);
        const hasMore = components.length > maxShow;

        componentsToShow.forEach((component, index) => {
          const isLast = index === componentsToShow.length - 1 && !hasMore;
          const prefix = isLast ? '    └─' : '    ├─';
          const nameWithDesc = component.description
            ? `${component.name} ${chalk.dim(`- ${component.description}`)}`
            : component.name;
          console.log(chalk.dim(`${prefix} ${nameWithDesc}`));
        });

        if (hasMore) {
          const remaining = components.length - maxShow;
          console.log(chalk.dim(`    └─ ... and ${remaining} more`));
        }

        console.log();
      }
    }

    console.log(chalk.bold('Install paths:'));
    // File-based components (profiles, prompts)
    const fileComponentTypes = ['profiles', 'prompts'] as const;
    for (const type of fileComponentTypes) {
      const components = manifest.components[type];
      if (components && components.length > 0) {
        const targetPath = manifest.install?.[type] || DEFAULT_INSTALL_PATHS[type];
        console.log(chalk.dim(`  ${type} → ${targetPath}`));
      }
    }
    // Packs (JSON merge into permission-packs.json)
    if (manifest.components.packs && manifest.components.packs.length > 0) {
      console.log(chalk.dim(`  packs → ${PERMISSION_PACKS_PATH} (merge)`));
    }
    console.log();

    if (manifest.files || manifest.exclude) {
      console.log(chalk.bold('File patterns:'));

      if (manifest.files) {
        console.log(chalk.dim(`  include: ${manifest.files.join(', ')}`));
      }

      if (manifest.exclude) {
        console.log(chalk.dim(`  exclude: ${manifest.exclude.join(', ')}`));
      }

      console.log();
    }
  } catch (error) {
    console.error();
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
