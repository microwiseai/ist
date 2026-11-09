/**
 * End-to-end: a free base kit ships tda-manager WITHOUT smon perms; a paid add-on
 * (smon-kit shape) grants Bash(smon:*) on install and revokes it on uninstall.
 *
 * Hermetic: temp HOME (the real ~/.ist is never touched) and both kits are
 * GENERATED fixtures in a temp dir, installed with `deps: 'none'`.
 * (Previously this read the sibling working dirs `../tda-kit-free` and
 * `../smon-kit`: the former no longer exists, and the real smon-kit now declares
 * an npm dependency that a default-mode install would `npm install -g`.)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root: string;
let tmpHome: string;
let origHome: string | undefined;
let FREE: string;
let SMON: string;

const BASE_PROFILE = `---
name: tda-manager
extends: _base
allowedTools:
  - Bash(imessenger:*)
  - Bash(isesh:*)
---

# Manager Role
`;

async function writeKit(dir: string, manifest: object, files: Record<string, string>): Promise<string> {
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), body);
  }
  await writeFile(join(dir, 'skit.json'), JSON.stringify(manifest));
  return dir;
}

beforeAll(async () => {
  origHome = process.env.HOME;
  root = await mkdtemp(join(tmpdir(), 'skit-overlay-'));
  tmpHome = join(root, 'home');
  await mkdir(tmpHome, { recursive: true });
  process.env.HOME = tmpHome;

  FREE = await writeKit(
    join(root, 'tda-kit-free'),
    {
      name: '@ist/tda-kit-free',
      version: '1.0.0',
      type: 'skit',
      files: ['skit.json', 'profiles/tda-manager.md'],
      components: { profiles: [{ name: 'tda-manager', file: 'profiles/tda-manager.md', description: 'x' }] },
    },
    { 'profiles/tda-manager.md': BASE_PROFILE }
  );
  SMON = await writeKit(
    join(root, 'smon-kit'),
    {
      name: '@ist/smon-kit',
      version: '1.0.0',
      type: 'skit',
      profilePermissions: { 'tda-manager': ['Bash(smon:*)', 'Bash(speek:*)', 'Bash(swait:*)'] },
      files: ['skit.json', 'prompts/smon-usage.md'],
      components: { prompts: [{ name: 'smon-usage', file: 'prompts/smon-usage.md', description: 'x' }] },
    },
    { 'prompts/smon-usage.md': '# smon usage\n' }
  );
});

afterAll(async () => {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  await rm(root, { recursive: true, force: true });
});

describe('profile permission overlay lifecycle', () => {
  it('grants on smon-kit install, revokes on uninstall; base perms untouched', async () => {
    const { installSkit, uninstallSkit } = await import('../lib.js');
    const profile = join(tmpHome, '.ist', 'profiles', 'tda-manager.md');

    // 1. Install free base — profile arrives WITHOUT smon perms.
    const freeRes = await installSkit(FREE, { deps: 'none', installedVersionLookup: () => undefined });
    expect(freeRes.success, freeRes.error).toBe(true);
    let content = await readFile(profile, 'utf-8');
    expect(content).not.toContain('Bash(smon:*)');
    expect(content).toContain('Bash(isesh:*)');

    // 2. Install paid add-on — overlay grants smon perms.
    const smonRes = await installSkit(SMON, { deps: 'none', installedVersionLookup: () => undefined });
    expect(smonRes.success, smonRes.error).toBe(true);
    content = await readFile(profile, 'utf-8');
    expect(content).toContain('Bash(smon:*)');

    // registry recorded the grant for reversal
    const reg = JSON.parse(await readFile(join(tmpHome, '.ist', 'installed-kits.json'), 'utf-8'));
    expect(reg['@ist/smon-kit'].profileGrants['tda-manager']).toContain('Bash(smon:*)');

    // 3. Uninstall add-on — overlay reverted, base perms intact.
    const un = await uninstallSkit('@ist/smon-kit');
    expect(un.success).toBe(true);
    content = await readFile(profile, 'utf-8');
    expect(content).not.toContain('Bash(smon:*)');
    expect(content).toContain('Bash(isesh:*)'); // base permission preserved
  });
});
