/**
 * Boundary guard: the core `.` entry graph must NOT import from `./adapters`.
 *
 * The `.` entry is zero-dependency and I/O-free; only `./adapters` may touch
 * git/fs/network. This test statically scans every non-test source file OUTSIDE
 * `src/adapters/` and asserts none of them reference the adapters subtree — so an
 * accidental `import { ... } from './adapters/...'` in core code fails CI.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const adaptersDir = dirname(fileURLToPath(import.meta.url));
const srcDir = dirname(adaptersDir);

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('adapters import boundary', () => {
  it('no core (non-adapter) source imports the adapters subtree', () => {
    const coreFiles = listTsFiles(srcDir).filter(
      (f) => !f.startsWith(adaptersDir) && !f.endsWith('.test.ts'),
    );
    // Guard against a silent empty scan.
    expect(coreFiles.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    const importFrom = /\bfrom\s+['"]([^'"]+)['"]/g;
    for (const file of coreFiles) {
      const src = readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = importFrom.exec(src)) !== null) {
        const spec = m[1];
        if (/(^|\/)adapters(\/|$)/.test(spec)) {
          offenders.push(`${relative(srcDir, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('adapters only depend on core (`..`) and node built-ins (no third-party runtime dep)', () => {
    const adapterFiles = listTsFiles(adaptersDir).filter((f) => !f.endsWith('.test.ts'));
    expect(adapterFiles.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    const importFrom = /\bimport\b[^'"]*\bfrom\s+['"]([^'"]+)['"]/g;
    for (const file of adapterFiles) {
      const src = readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = importFrom.exec(src)) !== null) {
        const spec = m[1];
        const ok = spec.startsWith('.') || spec.startsWith('node:');
        if (!ok) offenders.push(`${relative(srcDir, file)} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
