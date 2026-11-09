/**
 * ManifestWritePort adapter (L1) — write the bumped `version` via `node:fs`,
 * preserving the manifest file's exact formatting/indentation.
 *
 * ★ L1 ordering (QA carry-over): runRelease calls {@link writeVersion} right
 * before {@link GitPort.commit}, so the staged manifest carries the NEW version
 * (never the old one). This adapter only performs the write; the ordering lives
 * in the assembly layer.
 *
 * Formatting preservation: rather than `JSON.parse`→`JSON.stringify` (which would
 * reflow indentation, drop trailing newlines, and reorder nothing but still
 * normalize whitespace), we do a surgical text replacement of the top-level
 * `"version": "…"` value. Every other byte of the file is left untouched.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { ManifestWritePort } from '../ports.js';

/** The manifest had no top-level `"version"` string field to update. */
export class ManifestVersionFieldMissingError extends Error {
  readonly code = 'MANIFEST_VERSION_MISSING' as const;
  readonly path: string;
  constructor(path: string) {
    super(
      `manifest write: no \`"version": "…"\` field found in "${path}" — cannot set the ` +
        `release version. The manifest must declare a string \`version\`.`,
    );
    this.name = 'ManifestVersionFieldMissingError';
    this.path = path;
    Object.setPrototypeOf(this, ManifestVersionFieldMissingError.prototype);
  }
}

/**
 * Locate the value span of the TOP-LEVEL `"version"` string field (brace depth 1
 * inside the root object). A brace/bracket-depth-aware, string-aware scan — so a
 * nested `"version"` (e.g. inside `dependencies`) or the word "version" appearing
 * inside another value string is never mistaken for the field we bump.
 *
 * Returns the `[start, end)` character span of the value text (between the quotes)
 * or null when there is no top-level string `version`.
 */
function findTopLevelVersionValueSpan(source: string): { start: number; end: number } | null {
  const n = source.length;
  let i = 0;
  let depth = 0;
  while (i < n) {
    const c = source[i];
    if (c === '"') {
      // Read a string token, collecting its (unescaped-enough) contents to allow
      // an exact key comparison; escapes are consumed so an embedded quote/brace
      // cannot desync the scan.
      const contentStart = i + 1;
      i++;
      let str = '';
      while (i < n) {
        const ch = source[i];
        if (ch === '\\') {
          str += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (ch === '"') break;
        str += ch;
        i++;
      }
      const contentEnd = i; // index of the closing quote
      i++; // step past closing quote

      // Is this string a KEY? (next non-whitespace char is a colon)
      let j = i;
      while (j < n && /\s/.test(source[j]!)) j++;
      const isKey = source[j] === ':';

      if (isKey && depth === 1 && str === 'version') {
        // Parse the value; only a string value is a bumpable version.
        let k = j + 1;
        while (k < n && /\s/.test(source[k]!)) k++;
        if (source[k] !== '"') return null; // non-string version → treat as absent
        const valStart = k + 1;
        let m = valStart;
        while (m < n) {
          const ch = source[m];
          if (ch === '\\') {
            m += 2;
            continue;
          }
          if (ch === '"') break;
          m++;
        }
        return { start: valStart, end: m };
      }
      // A key we don't care about, or any value string — already fully consumed.
      void contentStart;
      void contentEnd;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    i++;
  }
  return null;
}

/**
 * Replace the TOP-LEVEL `"version"` string value in `source` with `nextVersion`,
 * preserving all surrounding formatting. Returns null if no such field exists.
 * Nested `version` keys and "version" substrings inside other values are left
 * untouched. Exported (pure, no I/O) for direct unit testing.
 */
export function replaceManifestVersion(source: string, nextVersion: string): string | null {
  const span = findTopLevelVersionValueSpan(source);
  if (span === null) return null;
  return source.slice(0, span.start) + nextVersion + source.slice(span.end);
}

/** Concrete {@link ManifestWritePort} backed by `node:fs`. */
export class FsManifestWriteAdapter implements ManifestWritePort {
  writeVersion(path: string, nextVersion: string): void {
    const source = readFileSync(path, 'utf8');
    const updated = replaceManifestVersion(source, nextVersion);
    if (updated === null) throw new ManifestVersionFieldMissingError(path);
    // Idempotent: skip the write (and mtime churn) if nothing changed.
    if (updated !== source) writeFileSync(path, updated, 'utf8');
  }
}
