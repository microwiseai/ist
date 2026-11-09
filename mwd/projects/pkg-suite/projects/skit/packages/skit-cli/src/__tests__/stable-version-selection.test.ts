/**
 * Stable-only version selection (skit-local; distkit policy NOT pulled in, ADR 0001 D0).
 *
 * Regression: @ist/tda-kit has 29 versions. glpkg 0.14.5 Phase-A read only the
 * first page (20) and took versions[0] → `0.10.0-dev.0` (a downgrade AND a dev
 * build). Rule: unspecified/latest → highest STABLE; prerelease only when exact.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  selectStableVersion,
  resolveVersion,
  resolveRequestedVersion,
  listGitlabKitVersions,
  downloadKitViaExecutor,
  type KitDownloadDeps,
} from '../lib.js';
import type { FetchGenericTarget, FetchGenericDest } from '@glpkg/cli';

/** 29 versions in GitLab listing order (oldest first). */
const TDA_29 = [
  '0.1.0', '0.3.0', '0.3.1', '0.3.2', '0.3.3', '0.3.4', '0.4.0', '0.4.1', '0.4.2',
  '0.5.0', '0.6.0', '0.7.0', '0.8.0', '0.8.1', '0.8.2', '0.8.3', '0.9.0', '0.9.1',
  '0.10.0-dev.0', '0.10.0-dev.1', // ← end of GitLab page 1 (20)
  '0.10.0', '0.10.1-dev.0', '0.10.1',
  '0.11.0-dev.0', '0.11.0-dev.1', '0.11.0-dev.2', '0.11.0-dev.3', '0.11.0-dev.4', '0.11.0-dev.5',
];

describe('selectStableVersion / resolveVersion — 29-version tda-kit list', () => {
  it('has 29 versions', () => expect(TDA_29).toHaveLength(29));

  it('unspecified/latest → 0.10.1 (highest stable, not a newer dev, not page-1 dev)', () => {
    expect(selectStableVersion(TDA_29, '@ist/tda-kit')).toBe('0.10.1');
    expect(resolveVersion(TDA_29, 'latest')).toBe('0.10.1');
    expect(selectStableVersion([...TDA_29].reverse(), '@ist/tda-kit')).toBe('0.10.1');
  });

  it('exact prerelease 0.11.0-dev.5 → 0.11.0-dev.5', () => {
    expect(resolveVersion(TDA_29, '0.11.0-dev.5')).toBe('0.11.0-dev.5');
  });

  it('a range never resolves to a prerelease', () => {
    expect(resolveVersion(TDA_29, '^0.10.0')).toBe('0.10.1');
  });

  it('no stable version → clear error listing prereleases + exact-install hint', () => {
    expect(() => selectStableVersion(['0.1.0-dev.0', '0.1.0-dev.1'], '@ist/x-kit')).toThrow(
      /No stable version of '@ist\/x-kit'.*0\.1\.0-dev\.1, 0\.1\.0-dev\.0.*skit install @ist\/x-kit@0\.1\.0-dev\.1/s
    );
  });

  it('no versions at all → "No versions found"', () => {
    expect(() => selectStableVersion([], '@ist/x-kit')).toThrow(/No versions found/);
  });
});

describe('prerelease ordering is semver-numeric (glpkg compares prerelease as strings: dev.10 < dev.5)', () => {
  const PRE = ['0.11.0-dev.5', '0.11.0-dev.10', '0.11.0-dev.9'];

  it('a prerelease range picks dev.10 over dev.5', () => {
    expect(resolveVersion(PRE, '>=0.11.0-dev.0')).toBe('0.11.0-dev.10');
    expect(resolveVersion([...PRE].reverse(), '^0.11.0-dev.0')).toBe('0.11.0-dev.10');
  });

  it('no-stable error suggests dev.10 (highest), not dev.5', () => {
    expect(() => selectStableVersion(PRE, '@ist/x-kit')).toThrow(
      /only prereleases exist: 0\.11\.0-dev\.10, 0\.11\.0-dev\.9, 0\.11\.0-dev\.5.*@ist\/x-kit@0\.11\.0-dev\.10/s
    );
  });

  it('gitlab route ignores the glpkg probe version (string-sorted dev.5) and ranges by semver', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skit-pre-'));
    try {
      const specs: string[] = [];
      let fetched: string | undefined;
      const d: KitDownloadDeps = {
        resolveTarget: (async (pkg: { version: string }) => {
          specs.push(pkg.version);
          const version = pkg.version === 'latest' ? '0.11.0-dev.5' : pkg.version; // glpkg string sort
          return {
            scope: '@ist', name: 'x-kit', version, registryEndpoint: 'x', projectId: 7,
            host: 'gitlab.com', packageName: '@ist/x-kit', filename: `ist__x-kit-${version}.tar.gz`,
          } as FetchGenericTarget;
        }) as KitDownloadDeps['resolveTarget'],
        listGitlabVersions: async () => PRE,
        execFetch: (async (_d: unknown, t: FetchGenericTarget, dest: FetchGenericDest) => {
          fetched = t.version;
          await writeFile(join(dest.outputDir, 'skit.json'), '{"name":"@ist/x-kit"}');
          return { success: true };
        }) as KitDownloadDeps['execFetch'],
      };
      await downloadKitViaExecutor('@ist/x-kit@>=0.11.0-dev.0', dir, { source: 'gitlab' }, d);
      expect(specs).toEqual(['latest', '0.11.0-dev.10']);
      expect(fetched).toBe('0.11.0-dev.10');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveRequestedVersion (proxy) — server `latest` is not trusted', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('picks the stable from `versions` even if the server says latest=dev', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ name: '@ist/tda-kit', versions: [...TDA_29].reverse(), latest: '0.11.0-dev.5' }),
          { status: 200 }
        )
      )
    );
    await expect(resolveRequestedVersion('@ist/tda-kit', 'latest')).resolves.toBe('0.10.1');
    await expect(resolveRequestedVersion('@ist/tda-kit', '0.11.0-dev.5')).resolves.toBe('0.11.0-dev.5');
  });
});

describe('listGitlabKitVersions — GitLab list query rules', () => {
  const TARGET = { host: 'gitlab.com', projectId: 7, scope: '@ist', name: 'tda-kit', packageName: '@ist/tda-kit' };
  /** GitLab-like server: created_at desc, 20 rows/page as requested by tests, x-next-page. */
  function server(urls: string[], opts: { nextHeader?: boolean } = {}) {
    const desc = [...TDA_29].reverse().map((version) => ({ name: 'ist__tda-kit', version }));
    return (async (url: string) => {
      urls.push(url);
      const q = new URL(url).searchParams;
      const exact = q.get('package_version');
      if (exact) {
        const hit = desc.filter((r) => r.version === exact);
        return new Response(JSON.stringify([...hit, { name: 'ist__tda-kit-extra', version: exact }]), { status: 200 });
      }
      const page = Number(q.get('page'));
      const slice = page === 1 ? desc.slice(0, 20) : desc.slice(20);
      const body = page === 1 ? [...slice, { name: 'ist__tda-kit-extra', version: '9.9.9' }] : slice;
      const headers: Record<string, string> =
        opts.nextHeader === false ? {} : { 'x-next-page': page === 1 ? '2' : '' };
      return new Response(JSON.stringify(body), { status: 200, headers });
    }) as unknown as typeof fetch;
  }

  it('newest first (created_at desc, per_page=100), follows x-next-page, exact-name rows only', async () => {
    const urls: string[] = [];
    const versions = await listGitlabKitVersions(TARGET, 'tok', server(urls));
    expect(urls).toHaveLength(2);
    for (const u of urls) {
      const q = new URL(u).searchParams;
      expect(u).toContain('/projects/7/packages?');
      expect(q.get('package_type')).toBe('generic');
      expect(q.get('package_name')).toBe('ist__tda-kit');
      expect(q.get('order_by')).toBe('created_at');
      expect(q.get('sort')).toBe('desc');
      expect(q.get('per_page')).toBe('100');
      expect(q.get('package_version')).toBeNull();
    }
    expect(urls.some((u) => u.includes('order_by=version'))).toBe(false);
    expect(versions.sort()).toEqual([...TDA_29].sort());
    expect(versions).not.toContain('9.9.9');
  });

  it('no x-next-page header → stops after the first page', async () => {
    const urls: string[] = [];
    await listGitlabKitVersions(TARGET, null, server(urls, { nextHeader: false }));
    expect(urls).toHaveLength(1);
  });

  it('exact lookup → ONE request with package_version filter', async () => {
    const urls: string[] = [];
    await expect(listGitlabKitVersions(TARGET, null, server(urls), { version: '0.11.0-dev.5' })).resolves.toEqual([
      '0.11.0-dev.5',
    ]);
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]).searchParams.get('package_version')).toBe('0.11.0-dev.5');
    const miss: string[] = [];
    await expect(listGitlabKitVersions(TARGET, null, server(miss), { version: '9.9.9' })).resolves.toEqual([]);
    expect(miss).toHaveLength(1);
  });

  it('HTTP failure is surfaced (not "no versions")', async () => {
    const fetchImpl = (async () => new Response('no', { status: 401 })) as unknown as typeof fetch;
    await expect(
      listGitlabKitVersions({ host: 'gitlab.com', projectId: 7, scope: '@ist', name: 'tda-kit' }, null, fetchImpl)
    ).rejects.toThrow(/HTTP 401/);
  });
});

describe('downloadKitViaExecutor --source gitlab — glpkg only ever gets an EXACT version', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'skit-stable-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function deps(seen: { specs: string[]; listed: number; fetched?: string }): KitDownloadDeps {
    return {
      // Simulates glpkg 0.14.5: 'latest' → page-1 versions[0] (desc) = 0.10.0-dev.1.
      resolveTarget: (async (pkg: { version: string }) => {
        seen.specs.push(pkg.version);
        const version = pkg.version === 'latest' ? '0.10.0-dev.1' : pkg.version;
        return {
          scope: '@ist', name: 'tda-kit', version, registryEndpoint: 'x', projectId: 7,
          host: 'gitlab.com', packageName: '@ist/tda-kit', filename: `ist__tda-kit-${version}.tar.gz`,
        } as FetchGenericTarget;
      }) as KitDownloadDeps['resolveTarget'],
      listGitlabVersions: async () => {
        seen.listed++;
        return TDA_29;
      },
      execFetch: (async (_d: unknown, t: FetchGenericTarget, dest: FetchGenericDest) => {
        seen.fetched = t.version;
        await writeFile(join(dest.outputDir, 'skit.json'), '{"name":"@ist/tda-kit"}');
        return { success: true };
      }) as KitDownloadDeps['execFetch'],
    };
  }

  it('unspecified → fetches 0.10.1 (not 0.10.0-dev.x)', async () => {
    const seen = { specs: [] as string[], listed: 0 } as { specs: string[]; listed: number; fetched?: string };
    await downloadKitViaExecutor('@ist/tda-kit', dir, { source: 'gitlab' }, deps(seen));
    expect(seen.listed).toBe(1);
    expect(seen.specs).toEqual(['latest', '0.10.1']);
    expect(seen.fetched).toBe('0.10.1');
  });

  it('exact 0.11.0-dev.5 → fetches dev.5, no listing', async () => {
    const seen = { specs: [] as string[], listed: 0 } as { specs: string[]; listed: number; fetched?: string };
    await downloadKitViaExecutor('@ist/tda-kit@0.11.0-dev.5', dir, { source: 'gitlab' }, deps(seen));
    expect(seen.listed).toBe(0);
    expect(seen.specs).toEqual(['0.11.0-dev.5']);
    expect(seen.fetched).toBe('0.11.0-dev.5');
  });

  it('only prereleases on GitLab → clear error, nothing fetched', async () => {
    const seen = { specs: [] as string[], listed: 0 } as { specs: string[]; listed: number; fetched?: string };
    const d = deps(seen);
    d.listGitlabVersions = async () => ['0.1.0-dev.0', '0.1.0-dev.1'];
    await expect(downloadKitViaExecutor('@ist/tda-kit', dir, { source: 'gitlab' }, d)).rejects.toThrow(
      /No stable version.*only prereleases/s
    );
    expect(seen.fetched).toBeUndefined();
  });
});
