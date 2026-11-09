/**
 * @ist/sesh-prompt - YAML frontmatter parsing
 */

import { PromptConfig } from '@ist/sesh-core';

/** Frontmatter parsing result */
export interface FrontmatterResult {
  metadata: Partial<PromptConfig>;
  body: string;
}

/** Parse frontmatter from prompt content */
export function parseFrontmatter(content: string): FrontmatterResult {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    return { metadata: {}, body: content };
  }

  const frontmatter = match[1];
  const body = match[2].trim();
  const metadata: Partial<PromptConfig> = {};

  for (const line of frontmatter.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();

    if (key === 'description') {
      metadata.description = value;
    } else if (key === 'when') {
      metadata.when = value;
    } else if (key === 'tags') {
      metadata.tags = value
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    }
  }

  return { metadata, body };
}

/** Serialize prompt config to markdown with frontmatter */
export function serializeFrontmatter(config: PromptConfig): string {
  const lines: string[] = ['---'];

  if (config.description) {
    lines.push(`description: ${config.description}`);
  }
  if (config.when) {
    lines.push(`when: ${config.when}`);
  }
  if (config.tags && config.tags.length > 0) {
    lines.push(`tags: ${config.tags.join(', ')}`);
  }

  lines.push('---', '', config.content);
  return lines.join('\n');
}
