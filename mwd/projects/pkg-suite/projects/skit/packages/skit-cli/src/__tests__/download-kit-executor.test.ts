/**
 * Report 35 ③ S3/S4 — downloadKitViaExecutor (glpkg executor consumption).
 *
 * Hermetic (no network): the glpkg Phase-A resolver, Phase-B fetch, and the proxy
 * fetch are injected via KitDownloadDeps. Covers the source FLIP (default gitlab),
 * fail-loud propagation, the anonymous proxy path (R6), and the "skit.json not
 * found" misreport fix (report 34 §4).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetSkitConfigCache } from '../utils/skit-config.js';
import { downloadKitViaExecutor, type KitDownloadDeps } from '../lib.js';
import type { InstallDirective } from '@microwiseai/distkit';
import type { FetchGenericTarget, FetchGenericDest, AuthPort } from '@glpkg/cli';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'skit-kit-exec-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const FAKE_TARGET: FetchGenericTarget = {
  scope: '@ist',
  name: 'foo-kit',
  version: '1.0.0',
  registryEndpoint: 'https://gitlab.com/api/v4/groups/1/-/packages/npm/',
  projectId: 123,
  host: 'gitlab.com',
  packageName: '@ist/foo-kit',
  filename: 'foo-kit-1.0.0.tgz',
};

/** An execFetch that writes a skit.json (simulating a good unpack) then succeeds. */
function execFetchWritesManifest(capture?: { directive?: InstallDirective }) {
  return async (directive: InstallDirective, _t: FetchGenericTarget, dest: FetchGenericDest, _a: AuthPort) => {
    if (capture) capture.directive = directive;
    await writeFile(join(dest.outputDir, 'skit.json'), JSON.stringify({ name: '@ist/foo-kit' }));
    return { success: true, filePath: join(dest.outputDir, 'foo-kit-1.0.0.tgz') };
  };
}

describe('downloadKitViaExecutor — gitlab-direct (default / FLIP)', () => {
  it('runs Phase-A resolve → Phase-B fetch with a gitlab-registry generic directive', async () => {
    const cap: { directive?: InstallDirective } = {};
    const deps: KitDownloadDeps = {
      resolveTarget: async () => FAKE_TARGET,
      execFetch: execFetchWritesManifest(cap),
    };
    // No `source` → default is gitlab (the FLIP).
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, deps);
    await access(join(dir, 'skit.json')); // resolves ⇒ manifest present
    expect(cap.directive?.urlSource).toBe('gitlab-registry');
    expect(cap.directive?.installer).toBe('glpkg'); // execFetchGeneric asserts this
    expect(cap.directive?.tokenRequirement).toBe('gitlab-pat');
  });

  it('propagates a Phase-B THROW as-is (fail-loud, NOT "skit.json not found")', async () => {
    const deps: KitDownloadDeps = {
      resolveTarget: async () => FAKE_TARGET,
      execFetch: async () => {
        throw new Error('401 Unauthorized: private kit');
      },
    };
    await expect(downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, deps)).rejects.toThrow(
      /401 Unauthorized/
    );
  });

  it('S4 misreport fix: a "successful" fetch that produced NO skit.json fails as a download/access error', async () => {
    const deps: KitDownloadDeps = {
      resolveTarget: async () => FAKE_TARGET,
      // succeeds but writes nothing (exit-0-but-empty class)
      execFetch: async () => ({ success: true }),
    };
    await expect(downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, deps)).rejects.toThrow(
      /produced no skit\.json|download\/access failure/
    );
  });

  it('an unscoped kit name fails loud with actionable guidance', async () => {
    const deps: KitDownloadDeps = { resolveTarget: async () => FAKE_TARGET, execFetch: execFetchWritesManifest() };
    await expect(downloadKitViaExecutor('bare-kit@1.0.0', dir, { source: 'gitlab' }, deps)).rejects.toThrow(/unscoped/);
  });
});

describe('downloadKitViaExecutor — proxy (opt-in, anonymous R6)', () => {
  it('uses the anonymous proxy path and unpacks (no gitlab discovery)', async () => {
    let usedProxy = false;
    const deps: KitDownloadDeps = {
      downloadViaProxy: async (_n, _v, stagingDir) => {
        usedProxy = true;
        await writeFile(join(stagingDir, 'skit.json'), '{"name":"@ist/foo-kit"}');
        return 'ok';
      },
      // gitlab seams must NOT be called in proxy mode
      resolveTarget: async () => {
        throw new Error('resolveTarget must not run for --source proxy');
      },
    };
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'proxy' }, deps);
    expect(usedProxy).toBe(true);
    await access(join(dir, 'skit.json'));
  });

  it('proxy 401/403 (denied) fails loud, pointing at --source gitlab', async () => {
    const deps: KitDownloadDeps = {
      downloadViaProxy: async () => 'denied',
    };
    await expect(
      downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'proxy' }, deps)
    ).rejects.toThrow(/private.*--source gitlab/s);
  });

  it('proxy 401 reports the real HTTP status + URL (not "skit.json not found")', async () => {
    const deps: KitDownloadDeps = {
      downloadViaProxy: async () => ({
        outcome: 'denied',
        status: 401,
        url: 'https://proxy.test/generic/ist__foo-kit/1.0.0/ist__foo-kit-1.0.0.tar.gz',
      }),
    };
    const err = await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'proxy' }, deps).catch(
      (e: Error) => e
    );
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain('HTTP 401');
    expect(msg).toContain('https://proxy.test/generic/ist__foo-kit/1.0.0/ist__foo-kit-1.0.0.tar.gz');
    expect(msg).toMatch(/authentication required/i);
    expect(msg).not.toMatch(/skit\.json not found/i);
  });
});

// P2 S1 — host/group injection FLOWS into Phase-A resolveTarget (end-to-end via
// the real downloadKitViaExecutor path; only the network seam is injected). Proves
// the T1 chains are now LIVE, and that the default (zero-config) path passes
// neither host nor group (backward-compat).
describe('downloadKitViaExecutor — P2 host/group injection flows to Phase-A', () => {
  const origEnv = process.env;
  let cfgRoot: string;
  /** Capture the spec passed to resolveTarget. */
  function capturingDeps(spec: { value?: any }): KitDownloadDeps {
    return {
      resolveTarget: (async (pkg: any) => {
        spec.value = pkg;
        return FAKE_TARGET;
      }) as any,
      execFetch: execFetchWritesManifest(),
    };
  }

  beforeEach(() => {
    process.env = { ...origEnv };
    cfgRoot = mkdtempSync(join(tmpdir(), 'skit-p2e2e-'));
    process.env.XDG_CONFIG_HOME = cfgRoot; // empty → no config file
    delete process.env.IST_GITLAB_HOST;
    delete process.env.IST_GITLAB_GROUP;
    resetSkitConfigCache();
  });
  afterEach(() => {
    process.env = origEnv;
    resetSkitConfigCache();
    rmSync(cfgRoot, { recursive: true, force: true });
  });

  it('BACKWARD-COMPAT: no env/config → spec carries NEITHER host nor group', async () => {
    const spec: { value?: any } = {};
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, capturingDeps(spec));
    expect(spec.value).toMatchObject({ scope: '@ist', name: 'foo-kit', version: '1.0.0' });
    expect(spec.value.host).toBeUndefined();
    expect(spec.value.group).toBeUndefined();
  });

  it('IST_GITLAB_HOST set → spec.host flows (bare host)', async () => {
    process.env.IST_GITLAB_HOST = 'https://gitlab.acme.com/'; // scheme stripped by chain
    const spec: { value?: any } = {};
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, capturingDeps(spec));
    expect(spec.value.host).toBe('gitlab.acme.com');
  });

  it('IST_GITLAB_GROUP set → spec.group flows', async () => {
    process.env.IST_GITLAB_GROUP = 'acme-group';
    const spec: { value?: any } = {};
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, capturingDeps(spec));
    expect(spec.value.group).toBe('acme-group');
  });

  it('--group option flows as group even without env', async () => {
    const spec: { value?: any } = {};
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab', group: 'cli-group' }, capturingDeps(spec));
    expect(spec.value.group).toBe('cli-group');
  });

  it('explicit gitlab.com host is treated as default → NOT passed (no needless injection)', async () => {
    process.env.IST_GITLAB_HOST = 'gitlab.com';
    const spec: { value?: any } = {};
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, capturingDeps(spec));
    expect(spec.value.host).toBeUndefined();
  });
});

// 0.1.43-dev.1 regression: an UNSET source is proxy-first again (0.1.32 chain;
// owner-decision-2026-09-28-proxy-snapshot-driven). gitlab-direct is only a
// 401/403 fallback, so an anonymous install needs no glpkg scope mapping.
describe('downloadKitViaExecutor — default source: proxy first, gitlab fallback on 401/403', () => {
  const PROXY_TARBALL = 'https://proxy.test/generic/ist__foo-kit/1.0.0/ist__foo-kit-1.0.0.tar.gz';
  function trackingDeps(proxyResult: Awaited<ReturnType<NonNullable<KitDownloadDeps['downloadViaProxy']>>> | Error) {
    const seen = { proxy: 0, gitlab: 0 };
    const deps: KitDownloadDeps = {
      resolveVersion: async (_n, v) => (v === 'latest' ? '1.0.0' : v),
      downloadViaProxy: async (_n, _v, stagingDir) => {
        seen.proxy++;
        if (proxyResult instanceof Error) throw proxyResult;
        if (proxyResult === 'ok') await writeFile(join(stagingDir, 'skit.json'), '{"name":"@ist/foo-kit"}');
        return proxyResult;
      },
      resolveTarget: async () => {
        seen.gitlab++;
        return FAKE_TARGET;
      },
      execFetch: execFetchWritesManifest(),
    };
    return { seen, deps };
  }

  it('proxy 200 → proxy is used, gitlab never touched', async () => {
    const { seen, deps } = trackingDeps('ok');
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, {}, deps);
    expect(seen).toEqual({ proxy: 1, gitlab: 0 });
    await access(join(dir, 'skit.json'));
  });

  for (const status of [401, 403]) {
    it(`proxy ${status} → falls back to gitlab-direct and reports the fallback via onProgress`, async () => {
      const { seen, deps } = trackingDeps({ outcome: 'denied', status, url: PROXY_TARBALL });
      const progress: string[] = [];
      await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { onProgress: (m) => progress.push(m) }, deps);
      expect(seen).toEqual({ proxy: 1, gitlab: 1 });
      await access(join(dir, 'skit.json'));
      expect(progress.join('\n')).toMatch(new RegExp(`HTTP ${status}.*falling back to GitLab`, 's'));
    });
  }

  it('proxy version lookup 401 → also falls back to gitlab', async () => {
    const { RegistryHttpError } = await import('../utils/npm-auth.js');
    const { seen, deps } = trackingDeps('ok');
    deps.resolveVersion = async () => {
      throw new RegistryHttpError('Failed to resolve versions: HTTP 401', 401, 'https://proxy.test/v');
    };
    await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, {}, deps);
    expect(seen).toEqual({ proxy: 0, gitlab: 1 });
  });

  it('proxy 404/500 → NO fallback; error carries the real status + URL', async () => {
    for (const status of [404, 500]) {
      const err = new Error(
        `Failed to download package '@ist/foo-kit@1.0.0': HTTP ${status} — GET ${PROXY_TARBALL}`
      );
      const { seen, deps } = trackingDeps(err);
      await expect(downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, {}, deps)).rejects.toThrow(
        new RegExp(`HTTP ${status}.*${PROXY_TARBALL.replace(/[.]/g, '\\.')}`)
      );
      expect(seen.gitlab).toBe(0);
    }
  });

  it('proxy 401 AND gitlab fallback fails → both causes in the error', async () => {
    const { deps } = trackingDeps({ outcome: 'denied', status: 401, url: PROXY_TARBALL });
    deps.resolveTarget = async () => {
      throw new Error('No scope mapping found for @ist');
    };
    const err = (await downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, {}, deps).catch((e) => e)) as Error;
    expect(err.message).toContain('HTTP 401');
    expect(err.message).toContain(PROXY_TARBALL);
    expect(err.message).toMatch(/gitlab fallback: No scope mapping found for @ist/);
  });

  it('explicit --source proxy → no fallback on 401', async () => {
    const { seen, deps } = trackingDeps({ outcome: 'denied', status: 401, url: PROXY_TARBALL });
    await expect(
      downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'proxy' }, deps)
    ).rejects.toThrow(/private.*HTTP 401/s);
    expect(seen.gitlab).toBe(0);
  });

  it('explicit --source gitlab → proxy never touched, no fallback', async () => {
    const { seen, deps } = trackingDeps('ok');
    deps.resolveTarget = async () => {
      seen.gitlab++;
      throw new Error('gitlab down');
    };
    await expect(
      downloadKitViaExecutor('@ist/foo-kit@1.0.0', dir, { source: 'gitlab' }, deps)
    ).rejects.toThrow('gitlab down');
    expect(seen).toEqual({ proxy: 0, gitlab: 1 });
  });
});
