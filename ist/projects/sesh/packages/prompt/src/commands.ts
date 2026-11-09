/**
 * @ist/sesh-prompt - CLI command handlers
 */

import * as fs from 'fs';
import {
  PromptConfig,
  PromptScope,
  getCurrentSessionIdAsync,
  getCurrentProfile,
} from '@ist/sesh-core';
import {
  getPrompt,
  getPromptWithFallback,
  savePrompt,
  deletePrompt,
  listPrompts,
  listAllPrompts,
  getConfigVariables,
} from './prompt';
import { substituteVariables } from './template';

/** Output helpers */
function print(msg: string): void {
  console.log(msg);
}

function printError(msg: string): void {
  console.error(`Error: ${msg}`);
}

/** Get scope ID based on scope type */
async function getScopeId(
  scope: PromptScope,
  options: { session?: string; profile?: string }
): Promise<string | undefined> {
  switch (scope) {
    case 'global':
      return undefined;
    case 'profile':
      return options.profile || getCurrentProfile();
    case 'session':
      return options.session || (await getCurrentSessionIdAsync());
  }
}

/** Prompt command options */
export interface PromptCommandOptions {
  session?: string;
  profile?: string;
  scope?: PromptScope;
  raw: boolean;
  verbose: boolean;
}

/** Handle prompt commands */
export async function handlePrompt(
  subcommand: string | undefined,
  name: string | undefined,
  options: PromptCommandOptions
): Promise<number> {
  const scope: PromptScope = options.scope || 'global';
  const scopeId = await getScopeId(scope, options);

  // Validate profile scope requires profile ID
  if (scope === 'profile' && !scopeId) {
    printError('Profile scope requires --profile option or IST_PROFILE env var');
    return 1;
  }

  switch (subcommand) {
    case 'list': {
      if (options.verbose) {
        // Show prompts from all scopes (ucl format)
        const allPrompts = await listAllPrompts(options.session, options.profile);
        if (allPrompts.length === 0) {
          print('(no prompts)');
        } else {
          for (const p of allPrompts) {
            const prompt = getPrompt(p.name, p.scope, p.scopeId);
            print(`${p.name} (${p.scope})`);
            // Show when field (like ucl)
            if (prompt?.when) {
              print(`  ${prompt.when}`);
            }
          }
        }
      } else {
        // List from specific scope
        const prompts = await listPrompts(scope, scopeId);
        if (prompts.length === 0) {
          print(`(no prompts) [scope: ${scope}]`);
        } else {
          for (const p of prompts) {
            const prompt = getPrompt(p, scope, scopeId);
            print(`${p} (${scope})`);
            if (prompt?.when) {
              print(`  ${prompt.when}`);
            }
          }
        }
      }
      return 0;
    }

    case 'show': {
      if (!name) {
        printError('Usage: isesh prompt show <name> [--scope <scope>] [--raw]');
        return 1;
      }

      // If no scope specified, use fallback (session -> profile -> global)
      const prompt = options.scope
        ? getPrompt(name, scope, scopeId)
        : await getPromptWithFallback(name, options.session, options.profile);

      if (!prompt) {
        printError(`Prompt not found: ${name}`);
        return 1;
      }

      let content = prompt.content;

      // Apply config variable substitution if not raw
      if (!options.raw) {
        content = substituteVariables(content, await getConfigVariables(options.session));
      }

      // Print metadata if available
      if (prompt.description) {
        print(`# ${name}`);
        print(`Description: ${prompt.description}`);
        if (prompt.tags && prompt.tags.length > 0) {
          print(`Tags: ${prompt.tags.join(', ')}`);
        }
        print('---');
      }
      print(content);
      return 0;
    }

    case 'add': {
      if (!name) {
        printError('Usage: isesh prompt add <name> [--scope <scope>]');
        printError('  Pipe content via stdin or create interactively');
        return 1;
      }

      // Read content from stdin or create empty template
      let inputContent = '';
      try {
        // Try to read from stdin (for piped input)
        inputContent = fs.readFileSync(0, 'utf-8');
      } catch {
        // If no stdin, create a template
        inputContent = `---
description: New prompt
tags:
---
# ${name}

Your prompt content here.
`;
      }

      const newPrompt: PromptConfig = {
        name,
        content: inputContent.trim(),
      };

      // Try to parse frontmatter from input
      const frontmatterMatch = inputContent.match(
        /^---\n([\s\S]*?)\n---\n([\s\S]*)$/
      );
      if (frontmatterMatch) {
        const frontmatter = frontmatterMatch[1];
        newPrompt.content = frontmatterMatch[2].trim();

        for (const line of frontmatter.split('\n')) {
          const colonIdx = line.indexOf(':');
          if (colonIdx === -1) continue;
          const k = line.slice(0, colonIdx).trim();
          const v = line.slice(colonIdx + 1).trim();
          if (k === 'description') newPrompt.description = v;
          if (k === 'tags')
            newPrompt.tags = v
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean);
        }
      }

      const result = savePrompt(newPrompt, scope, scopeId);
      if (!result.success) {
        printError(result.error);
        return 1;
      }
      print(`Created prompt: ${name} (scope: ${scope})`);
      return 0;
    }

    case 'delete': {
      if (!name) {
        printError('Usage: isesh prompt delete <name> [--scope <scope>]');
        return 1;
      }
      const result = deletePrompt(name, scope, scopeId);
      if (!result.success) {
        printError(result.error);
        return 1;
      }
      print(`Deleted prompt: ${name} (scope: ${scope})`);
      return 0;
    }

    default:
      printError(
        'Usage: isesh prompt <list|show|add|delete> [name] [--scope <scope>]'
      );
      return 1;
  }
}
