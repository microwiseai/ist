/**
 * Cross-kit delete regression (handoff-skit-cross-kit-delete).
 *
 * Bug (0.1.43): cleanPreviousInstall deleted every file the kit recorded, with no
 * ownership check, on upgrade AND uninstall. Real damage: archkit 0.3.0→0.4.0
 * deleted debug-kit's prompts/global/arch-lint.md.
 *
 * Kit A and kit B both ship prompts/shared.md. Sandboxed to a temp HOME (the
 * real ~/.ist is never touched); kits are local directories (no network,
 * --deps none).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSkit, uninstallSkit } from '../lib.js';
import { uninstallCommand } from '../commands/uninstall.js';
import { readRegistry } from '../utils/installed-registry.js';

let root: string;
let home: string;
let origHome: string | undefined;

beforeEach(async () => {
  origHome = process.env.HOME;
  root = await mkdtemp(join(tmpdir(), 'skit-xkit-'));
  home = join(root, 'home');
  await mkdir(home, { recursive: true });
  process.env.HOME = home;
});

afterEach(async () => {
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  await rm(root, { recursive: true, force: true });
});

type PromptSpec = { name: string; body: string };

/** Write a local kit dir with the given prompts (+ optional pack). */
async function kit(
  dir: string,
  name: string,
  version: string,
  prompts: PromptSpec[],
  pack?: { name: string; data: unknown }
): Promise<string> {
  const kitDir = join(root, dir);
  await mkdir(join(kitDir, 'prompts'), { recursive: true });
  for (const p of prompts) await writeFile(join(kitDir, 'prompts', `${p.name}.md`), p.body);
  const components: Record<string, unknown> = {
    prompts: prompts.map((p) => ({ name: p.name, file: `prompts/${p.name}.md`, description: 'x' })),
  };
  if (pack) {
    await mkdir(join(kitDir, 'packs'), { recursive: true });
    await writeFile(join(kitDir, 'packs', `${pack.name}.json`), JSON.stringify(pack.data));
    components.packs = [{ name: pack.name, file: `packs/${pack.name}.json`, description: 'x' }];
  }
  await writeFile(
    join(kitDir, 'skit.json'),
    JSON.stringify({ name, version, description: 't', type: 'skit', files: ['skit.json', 'prompts/**/*.md'], components })
  );
  return kitDir;
}

const prompt = (n: string) => join(home, '.ist', 'prompts', 'global', `${n}.md`);
const exists = (p: string) => access(p).then(() => true, () => false);

async function install(dir: string, progress: string[] = []) {
  const res = await installSkit(dir, { deps: 'none', installedVersionLookup: () => undefined, onProgress: (m) => progress.push(m) });
  expect(res.success, res.error).toBe(true);
  return progress;
}

describe('cross-kit ownership — shared path survives the other kit', () => {
  let A1: string, A2: string, A2keep: string, B1: string;
  beforeEach(async () => {
    A1 = await kit('a1', '@t/kit-a', '0.3.0', [
      { name: 'shared', body: 'A' },
      { name: 'own-a', body: 'a1' },
      { name: 'gone-a', body: 'dropped in 0.4.0' },
    ]);
    // 0.4.0 drops shared + gone-a (the archkit 0.3.0→0.4.0 shape).
    A2 = await kit('a2', '@t/kit-a', '0.4.0', [{ name: 'own-a', body: 'a2' }]);
    A2keep = await kit('a2keep', '@t/kit-a', '0.4.1', [
      { name: 'shared', body: 'A2' },
      { name: 'own-a', body: 'a2' },
    ]);
    B1 = await kit('b1', '@t/kit-b', '0.1.0', [{ name: 'shared', body: 'B' }]);
  });

  it('install warns when a path is already recorded by another kit (overwrite, not refuse)', async () => {
    await install(B1);
    const progress = await install(A1);
    expect(progress.join('\n')).toMatch(/shared\.md is also installed by @t\/kit-b/);
    expect(await readFile(prompt('shared'), 'utf-8')).toBe('A'); // overwritten
    const reg = await readRegistry();
    expect(reg['@t/kit-a'].files).toContain('~/.ist/prompts/global/shared.md');
    expect(reg['@t/kit-b'].files).toContain('~/.ist/prompts/global/shared.md');
  });

  it('dry-run install warns too and writes nothing', async () => {
    await install(B1);
    const progress: string[] = [];
    const res = await installSkit(A1, { deps: 'none', installedVersionLookup: () => undefined, dryRun: true, onProgress: (m) => progress.push(m) });
    expect(res.success).toBe(true);
    expect(progress.join('\n')).toMatch(/shared\.md is also installed by @t\/kit-b — @t\/kit-a would overwrite/);
    expect(await exists(prompt('own-a'))).toBe(false);
  });

  it('A upgrade: deletes only files A dropped; keeps B\'s shared path', async () => {
    await install(B1);
    await install(A1);
    await install(A2);
    expect(await exists(prompt('shared'))).toBe(true); // B still owns it
    expect(await exists(prompt('gone-a'))).toBe(false); // dropped by A, unowned → deleted
    expect(await readFile(prompt('own-a'), 'utf-8')).toBe('a2');
    const reg = await readRegistry();
    expect(reg['@t/kit-a'].version).toBe('0.4.0');
    expect(reg['@t/kit-a'].files).not.toContain('~/.ist/prompts/global/shared.md');
  });

  it('A upgrade that still ships a file never deletes it (no clean-then-copy gap)', async () => {
    await install(A1);
    await install(A2keep);
    expect(await readFile(prompt('shared'), 'utf-8')).toBe('A2');
    expect(await exists(prompt('gone-a'))).toBe(false);
  });

  it('A uninstall keeps B\'s shared path; deletes A-only files', async () => {
    await install(B1);
    await install(A1);
    const res = await uninstallSkit('@t/kit-a');
    expect(res.success).toBe(true);
    expect(await exists(prompt('shared'))).toBe(true);
    expect(await exists(prompt('own-a'))).toBe(false);
    expect(res.removedFiles).not.toContain('~/.ist/prompts/global/shared.md');
  });

  it('B uninstall keeps A\'s shared path', async () => {
    await install(B1);
    await install(A1);
    await uninstallSkit('@t/kit-b');
    expect(await readFile(prompt('shared'), 'utf-8')).toBe('A');
    expect(await exists(prompt('own-a'))).toBe(true);
  });

  it('the LAST owner\'s uninstall deletes the shared path', async () => {
    await install(B1);
    await install(A1);
    await uninstallSkit('@t/kit-a');
    await uninstallSkit('@t/kit-b');
    expect(await exists(prompt('shared'))).toBe(false);
    expect(await readRegistry()).toEqual({});
  });

  it('CLI `skit uninstall` (uninstallCommand) applies the same ownership check', async () => {
    await install(B1);
    await install(A1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await uninstallCommand('@t/kit-a', {});
    } finally {
      log.mockRestore();
    }
    expect(await exists(prompt('shared'))).toBe(true);
    expect(await exists(prompt('own-a'))).toBe(false);
    expect(Object.keys(await readRegistry())).toEqual(['@t/kit-b']);
  });

  it('uninstall never deletes the merged permission-packs.json (other kits\' entries)', async () => {
    const PA = await kit('pa', '@t/pack-a', '1.0.0', [{ name: 'pa', body: 'x' }], { name: 'pack-a', data: { allow: ['A'] } });
    const PB = await kit('pb', '@t/pack-b', '1.0.0', [{ name: 'pb', body: 'x' }], { name: 'pack-b', data: { allow: ['B'] } });
    await install(PA);
    await install(PB);
    const packsFile = join(home, '.sesh', 'permission-packs.json');
    await uninstallSkit('@t/pack-a');
    const packs = JSON.parse(await readFile(packsFile, 'utf-8'));
    expect(packs.packs['pack-b']).toEqual({ allow: ['B'] });
  });
});
