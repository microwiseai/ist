/**
 * `dependencies.skit` (skit-to-skit recursive install) has been REMOVED — no kit
 * used it, and skit bundling is consolidated onto the snapshot package manager.
 *
 * This test used to guard H1 (a failing transitive `dependencies.skit` install
 * must fail loud, not be swallowed). With recursive install gone, the contract
 * inverts: a declared `dependencies.skit` is now a NO-OP — the field is ignored,
 * NOT recursively installed, so a parent that declares an (even broken) skit
 * dependency neither recurses into it nor fails because of it.
 *
 * Hermetic: global `fetch` is stubbed to reject, proving that NO child download
 * is even attempted (a recursion would hit fetch and throw).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installSkit } from '../lib.js';

const TEST_DIR = join(tmpdir(), 'skit-dep-failure-propagation-test');
const PARENT_DIR = join(TEST_DIR, 'parent');

/** Local parent kit whose only declared work is a (now no-op) skit dependency. */
async function writeParentWithSkitDep(): Promise<void> {
  await mkdir(PARENT_DIR, { recursive: true });
  const manifest = {
    name: '@test/parent-kit',
    version: '1.0.0',
    type: 'skit',
    dependencies: { skit: { '@test/missing-child-kit': '1.0.0' } },
    components: {},
    install: {},
  };
  await writeFile(join(PARENT_DIR, 'skit.json'), JSON.stringify(manifest, null, 2));
}

describe('dependencies.skit is a no-op (skit-to-skit recursive install removed)', () => {
  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await writeParentWithSkitDep();
    // If any recursion were attempted, the child (a non-local spec) would hit this
    // stubbed fetch and throw — so a success here PROVES no recursion happened.
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network blocked (test)');
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('ignores a declared skit dependency and never recurses into it', async () => {
    const result = await installSkit(PARENT_DIR);

    // The parent installs cleanly: the declared skit dep is ignored, not resolved.
    expect(result.success).toBe(true);
    // No child download was attempted (fetch was never reached).
    expect(fetch).not.toHaveBeenCalled();
  });
});
