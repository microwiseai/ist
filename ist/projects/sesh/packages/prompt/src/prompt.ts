/**
 * @ist/sesh-prompt - Prompt CRUD operations
 * Manages prompt templates stored in ~/.ist/prompts/
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  PromptConfig,
  PromptScope,
  Result,
  ok,
  err,
  getGlobalPromptsDir,
  getProfilePromptsDir,
  getSessionPromptsDir,
  getPromptPath,
  getCurrentSessionIdAsync,
  getCurrentProfile,
} from '@ist/sesh-core';
import { getSession } from '@ist/sesh-session';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter';
import { substituteVariables } from './template';

/** Ensure directory exists */
function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/** Get prompts directory for scope (session scope defaults to the current session). */
async function getPromptsDirForScope(scope: PromptScope, scopeId?: string): Promise<string> {
  switch (scope) {
    case 'global':
      return getGlobalPromptsDir();
    case 'profile':
      if (!scopeId) throw new Error('Profile ID required for profile scope');
      return getProfilePromptsDir(scopeId);
    case 'session':
      return getSessionPromptsDir(scopeId || (await getCurrentSessionIdAsync()));
  }
}

/** Check if prompt exists in specific scope */
export function promptExists(
  name: string,
  scope: PromptScope = 'global',
  scopeId?: string
): boolean {
  try {
    const filePath = getPromptPath(name, scope, scopeId);
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/** Get prompt by name from specific scope */
export function getPrompt(
  name: string,
  scope: PromptScope = 'global',
  scopeId?: string
): PromptConfig | null {
  try {
    const filePath = getPromptPath(name, scope, scopeId);
    const content = fs.readFileSync(filePath, 'utf-8');
    const { metadata, body } = parseFrontmatter(content);

    return {
      name,
      content: body,
      description: metadata.description,
      when: metadata.when,
      tags: metadata.tags,
    };
  } catch {
    return null;
  }
}

/**
 * Get prompt with fallback through scopes
 * Checks: session -> profile -> global
 */
export async function getPromptWithFallback(
  name: string,
  sessionId?: string,
  profile?: string
): Promise<PromptConfig | null> {
  const sid = sessionId || (await getCurrentSessionIdAsync());
  const prof = profile || getCurrentProfile();

  // 1. Check session prompts
  const sessionPrompt = getPrompt(name, 'session', sid);
  if (sessionPrompt) return sessionPrompt;

  // 2. Check profile prompts (if profile is set)
  if (prof) {
    const profilePrompt = getPrompt(name, 'profile', prof);
    if (profilePrompt) return profilePrompt;
  }

  // 3. Check global prompts
  return getPrompt(name, 'global');
}

/** Save prompt to specific scope */
export function savePrompt(
  config: PromptConfig,
  scope: PromptScope = 'global',
  scopeId?: string
): Result<void> {
  try {
    const filePath = getPromptPath(config.name, scope, scopeId);
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, serializeFrontmatter(config));
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** Delete prompt from specific scope */
export function deletePrompt(
  name: string,
  scope: PromptScope = 'global',
  scopeId?: string
): Result<void> {
  try {
    const filePath = getPromptPath(name, scope, scopeId);
    if (!fs.existsSync(filePath)) {
      return err(`Prompt not found: ${name}`);
    }
    fs.unlinkSync(filePath);
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** Recursively collect prompts from directory */
function collectPromptsRecursive(
  baseDir: string,
  currentDir: string,
  results: string[]
): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    // Skip if name starts with _
    if (entry.name.startsWith('_')) continue;

    const fullPath = path.join(currentDir, entry.name);

    if (entry.isDirectory()) {
      collectPromptsRecursive(baseDir, fullPath, results);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      // Get relative path from baseDir and remove .md extension
      const relativePath = path.relative(baseDir, fullPath);
      const promptName = relativePath.replace(/\.md$/, '');
      results.push(promptName);
    }
  }
}

/** List prompts from specific scope */
export async function listPrompts(
  scope: PromptScope = 'global',
  scopeId?: string
): Promise<string[]> {
  const dir = await getPromptsDirForScope(scope, scopeId);
  ensureDir(dir);

  try {
    const results: string[] = [];
    collectPromptsRecursive(dir, dir, results);

    return results;
  } catch {
    return [];
  }
}

/** Prompt with scope info */
export interface PromptWithScope {
  name: string;
  scope: PromptScope;
  scopeId?: string;
}

/**
 * Extract config variables from session config (SSOT: config.json)
 * Used for template variable substitution
 */
export async function getConfigVariables(sessionId?: string): Promise<Record<string, unknown>> {
  const sid = sessionId || (await getCurrentSessionIdAsync());
  const sessionConfig = getSession(sid);
  if (!sessionConfig) return {};

  const configVars: Record<string, unknown> = {};
  if (sessionConfig.workspace) configVars.workspace = sessionConfig.workspace;
  if (sessionConfig.profile) configVars.profile = sessionConfig.profile;
  if (sessionConfig.cli) configVars.cli = sessionConfig.cli;
  // Include custom variables from config
  if (sessionConfig.variables) {
    Object.assign(configVars, sessionConfig.variables);
  }
  return configVars;
}

/**
 * List all prompts from all scopes
 * Returns unique names, prioritizing session > profile > global
 */
export async function listAllPrompts(
  sessionId?: string,
  profile?: string
): Promise<PromptWithScope[]> {
  const sid = sessionId || (await getCurrentSessionIdAsync());
  const prof = profile || getCurrentProfile();
  const result: PromptWithScope[] = [];
  const seen = new Set<string>();

  // 1. Session prompts (highest priority)
  for (const name of await listPrompts('session', sid)) {
    if (!seen.has(name)) {
      seen.add(name);
      result.push({ name, scope: 'session', scopeId: sid });
    }
  }

  // 2. Profile prompts
  if (prof) {
    for (const name of await listPrompts('profile', prof)) {
      if (!seen.has(name)) {
        seen.add(name);
        result.push({ name, scope: 'profile', scopeId: prof });
      }
    }
  }

  // 3. Global prompts
  for (const name of await listPrompts('global')) {
    if (!seen.has(name)) {
      seen.add(name);
      result.push({ name, scope: 'global' });
    }
  }

  return result;
}

/**
 * Get prompt content with `{{var}}` placeholders replaced from the session config variables.
 */
export async function getPromptWithVariables(
  name: string,
  sessionId?: string,
  profile?: string
): Promise<string | null> {
  const prompt = await getPromptWithFallback(name, sessionId, profile);
  if (!prompt) return null;

  return substituteVariables(prompt.content, await getConfigVariables(sessionId));
}
