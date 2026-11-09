/**
 * Publish @microwiseai/skit to the PUBLIC npm registry (registry.npmjs.org).
 *
 * @microwiseai/skit is an esbuild self-contained bundle: its published
 * package.json declares ZERO runtime dependencies (see scripts/build.mjs), so it
 * installs from npmjs with no @microwiseai/@glpkg auth. This helper handles ONLY
 * the npmjs side of a dual publish (the GitLab/glpkg side is `npm run
 * publish:glpkg`).
 *
 * Flow:
 *   1. Load NPM_TOKEN from packages/skit-cli/.env (never printed).
 *   2. umask 077 + write a temporary .npmrc at the package root (mode 0600):
 *        @microwiseai:registry=https://registry.npmjs.org/
 *        //registry.npmjs.org/:_authToken=<NPM_TOKEN>
 *   3. Run `npm publish --registry=https://registry.npmjs.org`
 *      (adds `--tag <preid>` for a prerelease version, and --dry-run when this
 *      script is invoked with --dry-run).
 *   4. finally: ALWAYS delete the temporary .npmrc.
 *
 * The temp .npmrc lives at packages/skit-cli/.npmrc which is in .gitignore, so it
 * can never be committed; step 4 guarantees it is removed regardless of publish
 * outcome. The token value is never written to stdout/stderr.
 */
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org';
const dryRun = process.argv.includes('--dry-run');

/** Minimal .env parser — returns the value for `key`, or undefined. */
function readEnvVar(envPath, key) {
  if (!existsSync(envPath)) return undefined;
  const text = readFileSync(envPath, 'utf-8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() !== key) continue;
    let value = line.slice(eq + 1).trim();
    // strip matching surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

const envPath = join(root, '.env');
const token = readEnvVar(envPath, 'NPM_TOKEN');
if (!token) {
  console.error(`✗ NPM_TOKEN not found in ${envPath} (set NPM_TOKEN=<npm automation token>)`);
  process.exit(1);
}

const npmrcPath = join(root, '.npmrc');
const npmrcContent =
  `@microwiseai:registry=${REGISTRY}/\n` +
  `//registry.npmjs.org/:_authToken=${token}\n`;

// umask 077 so the token-bearing file is created 0600 (owner-only) even
// before the explicit mode is applied.
const prevMask = process.umask(0o077);
let publishStatus = 1;
try {
  writeFileSync(npmrcPath, npmrcContent, { mode: 0o600 });
  process.umask(prevMask);

  const args = ['publish', `--registry=${REGISTRY}`];
  // A prerelease (e.g. 0.1.44-dev.3) must never become npmjs `latest`: publish it
  // under its preid dist-tag (`dev`, `beta`, ...). Same version glpkg published —
  // this script never bumps, commits or tags (git tag/push is glpkg's job).
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
  const pre = /^\d+\.\d+\.\d+-([0-9A-Za-z-]+)/.exec(version);
  if (pre) args.push('--tag', /^\d+$/.test(pre[1]) ? 'next' : pre[1]);
  if (dryRun) args.push('--dry-run');

  console.log(
    `→ npm ${args.join(' ')}${dryRun ? '  (DRY RUN — nothing published)' : ''}`
  );

  const res = spawnSync('npm', args, { cwd: root, stdio: 'inherit' });
  publishStatus = res.status ?? 1;
  if (res.error) {
    console.error(`✗ failed to run npm publish: ${res.error.message}`);
  }
} finally {
  // Restore umask if the try block threw before restoring it.
  try { process.umask(prevMask); } catch { /* already restored */ }
  // ALWAYS remove the temp .npmrc so the token never lingers on disk.
  try {
    rmSync(npmrcPath, { force: true });
  } catch (err) {
    console.error(`⚠ could not remove temp .npmrc at ${npmrcPath}: ${err.message}`);
  }
}

process.exit(publishStatus);
