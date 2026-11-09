/**
 * skit prompt command - Kit-aware prompt management
 *
 * Groups prompts by their source kit using installed-kits.json registry.
 * Replaces the need for `isesh prompt list` for kit-managed prompts.
 */

import chalk from 'chalk';
import { readFile } from 'node:fs/promises';
import { listSkits, findOrphans } from '../lib.js';
import { expandPath } from '../utils/installed-registry.js';

type PromptScope = 'global' | 'profile';

interface PromptListOptions {
  json?: boolean;
  all?: boolean;
  profile?: string;
}

interface PromptShowOptions {
  raw?: boolean;
  profile?: string;
}

interface PromptEntry {
  name: string;
  path: string;
  scope: PromptScope;
  profileName?: string;
  description?: string;
  when?: string;
}

/**
 * Parse prompt file path into scope info
 */
function parsePromptPath(filePath: string): { scope: PromptScope; profileName?: string; name: string } | null {
  // Global: ~/.ist/prompts/global/foo.md
  const globalMatch = filePath.match(/prompts\/global\/(.+)\.md$/);
  if (globalMatch) {
    return { scope: 'global', name: globalMatch[1] };
  }

  // Profile: ~/.ist/prompts/profiles/<profile>/foo.md
  const profileMatch = filePath.match(/prompts\/profiles\/([^/]+)\/(.+)\.md$/);
  if (profileMatch) {
    return { scope: 'profile', profileName: profileMatch[1], name: profileMatch[2] };
  }

  return null;
}

/**
 * Check if a file path is a prompt
 */
function isPromptFile(filePath: string): boolean {
  return filePath.includes('/prompts/') && filePath.endsWith('.md');
}

/**
 * Read prompt file and extract frontmatter description
 */
async function readPromptMeta(filePath: string): Promise<{ description?: string; when?: string }> {
  try {
    const content = await readFile(expandPath(filePath), 'utf-8');
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
    if (!fmMatch) return {};

    const fm = fmMatch[1];
    const desc = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim();

    // when can be inline string or YAML list
    let when: string | undefined;
    const whenInline = fm.match(/^when:[ \t]+(\S.+)$/m);
    if (whenInline) {
      when = whenInline[1].trim();
    } else {
      // YAML list: find first "  - xxx" after "when:"
      const listMatch = fm.match(/^when:\s*\n\s+-\s+(.+)$/m);
      if (listMatch) {
        when = listMatch[1].trim().replace(/^["']|["']$/g, '');
      }
    }

    return { description: desc, when };
  } catch {
    return {};
  }
}

/**
 * Filter prompts by scope
 */
function matchesScope(
  parsed: { scope: PromptScope; profileName?: string },
  options: { all?: boolean; profile?: string }
): boolean {
  // --all: show everything
  if (options.all) return true;

  // --profile <name>: show only that profile's prompts
  if (options.profile) {
    return parsed.scope === 'profile' && parsed.profileName === options.profile;
  }

  // default: global only
  return parsed.scope === 'global';
}

/**
 * List prompts grouped by kit
 */
export async function promptListCommand(options: PromptListOptions): Promise<void> {
  const { json = false, all = false, profile } = options;

  try {
    const registry = await listSkits();
    const entries = Object.entries(registry);

    // Build kit -> prompts map (filtered by scope)
    const kitPrompts: Record<string, PromptEntry[]> = {};

    for (const [kitName, kit] of entries) {
      const prompts = kit.files.filter(isPromptFile);
      if (prompts.length === 0) continue;

      for (const p of prompts) {
        const parsed = parsePromptPath(p);
        if (!parsed) continue;
        if (!matchesScope(parsed, { all, profile })) continue;

        if (!kitPrompts[kitName]) kitPrompts[kitName] = [];
        const meta = await readPromptMeta(p);
        kitPrompts[kitName].push({
          name: parsed.name,
          path: p,
          scope: parsed.scope,
          profileName: parsed.profileName,
          ...meta,
        });
      }
    }

    // Find orphans if --all
    let orphanPrompts: string[] = [];
    if (all) {
      const orphans = await findOrphans();
      orphanPrompts = orphans.prompts;
    }

    if (json) {
      const result: Record<string, unknown> = { kits: kitPrompts };
      if (all && orphanPrompts.length > 0) {
        result.unmanaged = orphanPrompts;
      }
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    // Pretty print
    const kitEntries = Object.entries(kitPrompts);
    if (kitEntries.length === 0 && orphanPrompts.length === 0) {
      if (profile) {
        console.log(chalk.dim(`No prompts for profile: ${profile}`));
      } else {
        console.log(chalk.dim('No prompts installed'));
      }
      return;
    }

    // Scope label for header
    const scopeLabel = profile
      ? chalk.dim(` (profile: ${profile})`)
      : all
        ? chalk.dim(' (all scopes)')
        : '';

    console.log();

    for (const [kitName, prompts] of kitEntries) {
      const kit = registry[kitName];
      console.log(chalk.bold.cyan(kitName) + chalk.dim(` v${kit.version}`) + scopeLabel);

      for (const p of prompts) {
        const hint = p.when || p.description || '';
        const scopeTag = all && p.scope === 'profile'
          ? chalk.magenta(`[${p.profileName}] `)
          : '';

        if (hint) {
          console.log(`  ${scopeTag}${p.name} ${chalk.dim(`- ${hint}`)}`);
        } else {
          console.log(`  ${scopeTag}${p.name}`);
        }
      }
      console.log();
    }

    if (all && orphanPrompts.length > 0) {
      console.log(chalk.yellow.bold('[unmanaged]'));
      for (const p of orphanPrompts) {
        const name = p.replace(/^prompts\/(?:global|profiles\/[^/]+)\//, '').replace(/\.md$/, '');
        console.log(`  ${name}`);
      }
      console.log();
    }

    // Summary
    const totalKits = kitEntries.length;
    const totalPrompts = kitEntries.reduce((sum, [, prompts]) => sum + prompts.length, 0);
    console.log(chalk.dim(`${totalPrompts} prompts from ${totalKits} kits`));
    if (all && orphanPrompts.length > 0) {
      console.log(chalk.dim(`${orphanPrompts.length} unmanaged`));
    }
    console.log();
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

/**
 * Show a specific prompt's content
 */
export async function promptShowCommand(name: string, options: PromptShowOptions): Promise<void> {
  const { raw = false, profile } = options;

  try {
    const registry = await listSkits();

    // Find which kit owns this prompt
    let foundPath: string | null = null;
    let foundKit: string | null = null;

    for (const [kitName, kit] of Object.entries(registry)) {
      for (const filePath of kit.files) {
        if (!isPromptFile(filePath)) continue;
        const parsed = parsePromptPath(filePath);
        if (!parsed || parsed.name !== name) continue;

        // If --profile specified, match only that profile
        if (profile) {
          if (parsed.scope === 'profile' && parsed.profileName === profile) {
            foundPath = filePath;
            foundKit = kitName;
            break;
          }
        } else {
          // Default: prefer global, but accept profile too
          foundPath = filePath;
          foundKit = kitName;
          if (parsed.scope === 'global') break; // prefer global
        }
      }
      if (foundPath) break;
    }

    // Fallback: try reading directly
    if (!foundPath) {
      const searchPaths = profile
        ? [`~/.ist/prompts/profiles/${profile}/${name}.md`]
        : [`~/.ist/prompts/global/${name}.md`];

      for (const p of searchPaths) {
        try {
          await readFile(expandPath(p), 'utf-8');
          foundPath = p;
          break;
        } catch {
          // not found
        }
      }
    }

    if (!foundPath) {
      console.error(chalk.red(`Prompt not found: ${name}`));
      process.exitCode = 1;
      return;
    }

    const content = await readFile(expandPath(foundPath), 'utf-8');

    // Kit source info goes to stderr so stdout stays clean for piping
    if (!raw && foundKit) {
      console.error(chalk.dim(`# from ${foundKit}`));
    }

    console.log(content);
  } catch (error) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
