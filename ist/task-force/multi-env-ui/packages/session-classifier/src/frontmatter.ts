/**
 * Dependency-light YAML frontmatter reader.
 *
 * This intentionally parses ONLY top-level scalar `key: value` pairs, which is
 * all the classifier needs (`extends`, `profile-inherits`, `sessionRole`, `name`).
 * Block values (lists / nested maps such as `allowedTools:` or `cliWeights:`)
 * are skipped rather than mis-parsed, keeping the parser robust and zero-dep.
 */

const FRONTMATTER_RE = /^﻿?\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const SCALAR_LINE_RE = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/;

/**
 * Extract the top-level scalar frontmatter fields from a markdown document.
 * Returns `null` when no frontmatter block is present.
 */
export function parseFrontmatter(content: string): Record<string, string> | null {
  const m = FRONTMATTER_RE.exec(content);
  if (!m) return null;

  const out: Record<string, string> = {};
  for (const rawLine of m[1].split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    // Only top-level keys (no leading whitespace => not a list item / nested map).
    const km = SCALAR_LINE_RE.exec(line);
    if (!km) continue;

    let value = km[2].trim();
    // Strip trailing inline comments that are clearly comments ("# ...").
    // Keep it conservative: only when preceded by whitespace.
    const commentIdx = value.search(/\s+#/);
    if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();

    if (value === '') continue; // block scalar (list/map header) — skip
    // Strip surrounding quotes.
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[km[1]] = value;
  }
  return out;
}
