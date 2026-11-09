/**
 * Self-contained bundle build for @microwiseai/skit.
 *
 * Strategy (mirrors @glpkg/cli): esbuild bundles the ENTIRE runtime dependency
 * graph — @microwiseai/distkit(-schema), @glpkg/cli, chalk, commander, semver,
 * tar — inline into dist/, so the published package.json declares ZERO runtime
 * dependencies. npm then has nothing to resolve at install time → skit installs
 * from ANY registry (npmjs included) with no @microwiseai/@glpkg auth or .npmrc.
 *
 * This is what makes an npmjs publish possible at all: @microwiseai/distkit and
 * @microwiseai/distkit-schema are private-scoped and NOT on npmjs, so a plain
 * `dependencies` entry would E404 on a public install. Inlining removes them
 * from the resolution graph entirely.
 *
 * Node built-ins stay external (platform:node). Everything else is inlined.
 *
 * Two entry points (matching package.json):
 *   - bin  : src/index.ts  -> dist/index.js  (shebang + ESM shim, chmod 755)
 *   - lib  : src/lib.ts    -> dist/lib.js    (ESM shim)
 * Types (.d.ts) are emitted separately by `tsc --emitDeclarationOnly` — esbuild
 * bundles the runtime .js but produces no declarations.
 */
import esbuild from 'esbuild';
import { readFileSync, chmodSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));

// ESM-output shim: esbuild's CJS interop helper (`__require`) resolves a bundled
// CJS module's `require('node:events')` etc. by falling back to a GLOBAL `require`
// — `typeof require !== "undefined" ? require : throw`. In ESM there is no global
// `require`, so without this a bundled CJS dep (commander) throws "Dynamic require
// of 'node:events' is not supported" at load. We therefore define `require`.
//
// ⚠ COLLISION NOTE: skit inlines @glpkg/cli's PRE-BUNDLED ESM dist, which carries
// its OWN shim using `__createRequire` / `__filename` / `__dirname`. To avoid
// duplicate top-level bindings (SyntaxError), we (1) alias our createRequire to a
// UNIQUE name (`__skitCreateRequire`) and (2) do NOT re-declare `__dirname`/
// `__filename` — @glpkg/cli's inlined shim already provides those module-scoped,
// and skit's own source references none of them (the version read is the
// __SKIT_VERSION__ define, not `require('../package.json')`).
const esmShim = [
  "import { createRequire as __skitCreateRequire } from 'module';",
  'const require = __skitCreateRequire(import.meta.url);',
].join('\n');

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  // Inline the whole dep graph. Node built-ins are external automatically.
  // __SKIT_VERSION__ replaces the former `require('../package.json').version`
  // read (baked at build time — build runs during publish, after the bump).
  define: { __SKIT_VERSION__: JSON.stringify(pkg.version) },
  legalComments: 'none',
  logLevel: 'info',
  absWorkingDir: root,
};

// bin entry — keep the shebang, then the ESM shim.
await esbuild.build({
  ...shared,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  banner: { js: '#!/usr/bin/env node\n' + esmShim },
});
chmodSync(join(root, 'dist/index.js'), 0o755);

// lib entry (public library API) — same self-contained treatment.
await esbuild.build({
  ...shared,
  entryPoints: ['src/lib.ts'],
  outfile: 'dist/lib.js',
  banner: { js: esmShim },
});

// Emit the .d.ts declaration tree alongside the esbuild bundle: esbuild bundles
// the runtime .js but does NOT produce types, so the published `types` entries
// (dist/index.d.ts, dist/lib.d.ts) would be missing. tsc emits ONLY declarations
// (emitDeclarationOnly) — the .js bundles above are untouched.
execSync('npx tsc --emitDeclarationOnly', { cwd: root, stdio: 'inherit' });

console.log(
  `\n✓ self-contained bundle built for @microwiseai/skit@${pkg.version} (zero runtime deps)`
);
