import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// resolveAmbientGitlabToken reads ~/.config/glpkg/token via os.homedir() (which
// ignores the HOME env var on POSIX), so it can't be made anonymous via env.
// Mock it deterministically while preserving kit-executor's other exports (lib.ts
// imports createSkitAuthPort/buildKitDirective from the same module).
const { mockToken } = vi.hoisted(() => ({ mockToken: { value: null as string | null } }));
vi.mock('../distkit/kit-executor.js', async (orig) => ({
  ...(await (orig() as Promise<Record<string, unknown>>)),
  resolveAmbientGitlabToken: () => mockToken.value,
}));

import {
  scopePrefix,
  toDisplayName,
  latestByName,
  resolveGroupId,
  listGenericPackages,
  browseCommand,
} from './browse.js';
import { resetSkitConfigCache } from '../utils/skit-config.js';

/** Build a fetch Response-like object. */
function res(
  body: unknown,
  opts: { status?: number; statusText?: string; headers?: Record<string, string> } = {}
): Response {
  const status = opts.status ?? 200;
  const headers = opts.headers ?? {};
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: opts.statusText ?? '',
    json: async () => body,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  } as unknown as Response;
}

describe('browse — pure helpers', () => {
  it('scopePrefix maps scope → generic scope__ prefix', () => {
    expect(scopePrefix('@ist')).toBe('ist__');
    expect(scopePrefix('@mwd-tools')).toBe('mwd-tools__');
    expect(scopePrefix('ist')).toBe('ist__');
  });

  it('toDisplayName reconstructs @scope/name from scope__name', () => {
    expect(toDisplayName('ist__foo-kit')).toBe('@ist/foo-kit');
    expect(toDisplayName('mwd-tools__x')).toBe('@mwd-tools/x');
    expect(toDisplayName('no-separator')).toBe('no-separator');
  });

  it('latestByName dedupes keeping newest created_at', () => {
    const out = latestByName([
      { id: 1, name: 'ist__a', version: '1.0.0', package_type: 'generic', created_at: '2026-01-01' },
      { id: 2, name: 'ist__a', version: '2.0.0', package_type: 'generic', created_at: '2026-06-01' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].version).toBe('2.0.0');
  });
});

describe('browse — network helpers (stubbed fetch)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('resolveGroupId returns id (anonymous: no PRIVATE-TOKEN header)', async () => {
    const calls: { url: string; headers: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, headers: init?.headers ?? {} });
      return res({ id: 42 });
    }));
    const id = await resolveGroupId('gitlab.com', 'microwiseai', null);
    expect(id).toBe(42);
    expect(calls[0].url).toBe('https://gitlab.com/api/v4/groups/microwiseai');
    expect(calls[0].headers['PRIVATE-TOKEN']).toBeUndefined();
  });

  it('resolveGroupId encodes nested group path + attaches token', async () => {
    const calls: { url: string; headers: any }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, headers: init?.headers ?? {} });
      return res({ id: 7 });
    }));
    await resolveGroupId('gitlab.acme.com', 'microwiseai/sub', 'glpat-X');
    expect(calls[0].url).toBe('https://gitlab.acme.com/api/v4/groups/microwiseai%2Fsub');
    expect(calls[0].headers['PRIVATE-TOKEN']).toBe('glpat-X');
  });

  it('resolveGroupId 404 → "not found"; 403 → "private"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res({}, { status: 404 })));
    await expect(resolveGroupId('gitlab.com', 'nope', null)).rejects.toThrow(/not found/);
    vi.stubGlobal('fetch', vi.fn(async () => res({}, { status: 403 })));
    await expect(resolveGroupId('gitlab.com', 'priv', null)).rejects.toThrow(/private/);
  });

  it('listGenericPackages: newest-first query, follows x-next-page only', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i, name: `ist__k${i}`, version: '1.0.0', package_type: 'generic', created_at: '2026-01-01',
    }));
    const page2 = [{ id: 100, name: 'ist__last', version: '1.0.0', package_type: 'generic', created_at: '2026-01-01' }];
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      const isP2 = url.includes('page=2');
      return res(isP2 ? page2 : page1, { headers: { 'x-next-page': isP2 ? '' : '2' } });
    }));
    const all = await listGenericPackages('gitlab.com', 55, null);
    expect(all).toHaveLength(101);
    expect(urls).toHaveLength(2);
    for (const u of urls) {
      const q = new URL(u).searchParams;
      expect(q.get('package_type')).toBe('generic');
      expect(q.get('order_by')).toBe('created_at');
      expect(q.get('sort')).toBe('desc');
      expect(q.get('per_page')).toBe('100');
    }
    expect(urls.some((u) => u.includes('order_by=version'))).toBe(false);
  });

  it('listGenericPackages: a full page WITHOUT x-next-page stops (no guessing)', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: i, name: `ist__k${i}`, version: '1.0.0', package_type: 'generic', created_at: '2026-01-01',
    }));
    const fetchMock = vi.fn(async () => res(page1));
    vi.stubGlobal('fetch', fetchMock);
    expect(await listGenericPackages('gitlab.com', 55, null)).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('browseCommand (handler, stubbed fetch + hermetic env)', () => {
  const origEnv = process.env;
  let cfgRoot: string;
  let logs: string[];
  let errs: string[];

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...origEnv };
    cfgRoot = mkdtempSync(join(tmpdir(), 'skit-browse-'));
    process.env.XDG_CONFIG_HOME = cfgRoot;
    delete process.env.IST_GITLAB_HOST;
    mockToken.value = null; // anonymous by default
    resetSkitConfigCache();
    logs = [];
    errs = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void errs.push(a.join(' ')));
    process.exitCode = undefined;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.env = origEnv;
    resetSkitConfigCache();
    rmSync(cfgRoot, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  /** Stub fetch: groups/:path → {id}; groups/:id/packages → given packages. */
  function stubApi(packages: any[], capture?: { urls: string[]; headers: any[] }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      capture?.urls.push(url);
      capture?.headers.push(init?.headers ?? {});
      if (/\/groups\/[^/]+$/.test(url)) return res({ id: 999 });
      if (url.includes('/packages')) return res(packages, { headers: { 'x-total-pages': '1' } });
      return res({}, { status: 404 });
    }));
  }

  const PKGS = [
    { id: 1, name: 'ist__foo-kit', version: '1.0.0', package_type: 'generic', created_at: '2026-01-01' },
    { id: 2, name: 'mwd-tools__bar', version: '2.0.0', package_type: 'generic', created_at: '2026-01-01' },
  ];

  it('--scope @ist → exact scope__ filter + @scope/ display', async () => {
    stubApi(PKGS);
    await browseCommand('microwiseai', { scope: '@ist' });
    const out = logs.join('\n');
    expect(out).toContain('@ist/foo-kit');
    expect(out).not.toContain('@mwd-tools/bar'); // filtered out
  });

  it('no --scope → lists all generic packages', async () => {
    stubApi(PKGS);
    await browseCommand('microwiseai', {});
    const out = logs.join('\n');
    expect(out).toContain('@ist/foo-kit');
    expect(out).toContain('@mwd-tools/bar');
  });

  it('IST_GITLAB_HOST chain drives the request host', async () => {
    process.env.IST_GITLAB_HOST = 'gitlab.acme.com';
    const cap = { urls: [] as string[], headers: [] as any[] };
    stubApi(PKGS, cap);
    await browseCommand('acme-group', {});
    expect(cap.urls.every((u) => u.startsWith('https://gitlab.acme.com/'))).toBe(true);
  });

  it('anonymous by default (no PRIVATE-TOKEN header)', async () => {
    const cap = { urls: [] as string[], headers: [] as any[] };
    stubApi(PKGS, cap);
    await browseCommand('microwiseai', {});
    expect(cap.headers.every((h) => h['PRIVATE-TOKEN'] === undefined)).toBe(true);
    expect(logs.join('\n')).toContain('[anonymous]');
  });

  it('ambient token present → PRIVATE-TOKEN header attached', async () => {
    mockToken.value = 'glpat-ABC';
    const cap = { urls: [] as string[], headers: [] as any[] };
    stubApi(PKGS, cap);
    await browseCommand('microwiseai', {});
    expect(cap.headers.every((h) => h['PRIVATE-TOKEN'] === 'glpat-ABC')).toBe(true);
  });

  it('@-prefixed arg → warn + hint, strips @ and proceeds as group', async () => {
    const cap = { urls: [] as string[], headers: [] as any[] };
    stubApi(PKGS, cap);
    await browseCommand('@ist', {});
    expect(errs.join('\n')).toMatch(/takes a GitLab GROUP path/);
    expect(errs.join('\n')).toMatch(/--scope @ist/);
    // attempted '@ist'→'ist' as group path
    expect(cap.urls[0]).toBe('https://gitlab.com/api/v4/groups/ist');
  });

  it('--json emits structured output', async () => {
    stubApi(PKGS);
    await browseCommand('microwiseai', { json: true, scope: '@ist' });
    const parsed = JSON.parse(logs.join('\n'));
    expect(parsed).toEqual([
      expect.objectContaining({ name: '@ist/foo-kit', raw: 'ist__foo-kit', version: '1.0.0' }),
    ]);
  });

  it('group not found → error + exitCode 1', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res({}, { status: 404 })));
    await browseCommand('ghost', {});
    expect(errs.join('\n')).toMatch(/not found/);
    expect(process.exitCode).toBe(1);
  });
});
