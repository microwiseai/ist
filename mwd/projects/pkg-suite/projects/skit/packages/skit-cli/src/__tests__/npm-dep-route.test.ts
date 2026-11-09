/**
 * TEMP(D5) npm dependency route hotfix (replaced by the D5 package, ADR 0003):
 *  - `{ group }`-only registry entries resolve to the GitLab group npm registry
 *    (`/api/v4/groups/<id>/-/packages/npm/`), name->id cached per run;
 *  - `--source gitlab|proxy` and `--group` propagate to deps;
 *  - default: follow the kit route; proxy 401/403 + token -> gitlab retry,
 *    announced with both routes + URLs;
 *  - every failure names route + registry URL.
 *
 * execSync + fetch are mocked: nothing touches npm, GitLab or the proxy.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Call {
  command: string;
  npmrc?: string;
}
const calls: Call[] = [];
/** per-call behavior: return undefined = success, or an Error to throw */
let behavior: (call: Call) => Error | undefined = () => undefined;

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: vi.fn((command: string, opts?: { env?: NodeJS.ProcessEnv }) => {
      const p = opts?.env?.NPM_CONFIG_USERCONFIG;
      const call: Call = { command, npmrc: p && existsSync(p) ? readFileSync(p, 'utf-8') : undefined };
      calls.push(call);
      const err = behavior(call);
      if (err) throw err;
      return '';
    }),
  };
});

const lib = await import('../lib.js');
const { installNpmDeps, resolveGitlabGroupId, resolveGitlabDepRegistryUrl, buildGitlabGroupNpmUrl, resetGitlabGroupIdCache } =
  lib;

const PROXY = 'https://proxy.test.dev';
const GROUP_URL = 'https://gitlab.com/api/v4/groups/110834981/-/packages/npm/';
const REGISTRY = { '@mwd-tools': { group: 'microwiseai' } };
const DEPS = { '@mwd-tools/git-wip': '^0.1.0' };

const savedEnv = { ...process.env };
let home: string;
let fetchMock: ReturnType<typeof vi.fn>;

function npmError(status: number, url: string): Error {
  const e = new Error('Command failed: npm install -g') as Error & { stderr: string };
  e.stderr = `npm error code E${status}\nnpm error ${status} Unauthorized - GET ${url} - Authentication required`;
  return e;
}

beforeEach(() => {
  calls.length = 0;
  behavior = () => undefined;
  resetGitlabGroupIdCache();
  home = mkdtempSync(join(tmpdir(), 'skit-route-home-'));
  // Mutate in place (a replaced process.env object is not seen by os.homedir()).
  Object.assign(process.env, { HOME: home, IST_REGISTRY_URL: PROXY, GITLAB_TOKEN: 'glpat-testtoken123456' });
  delete process.env.IST_GITLAB_GROUP;
  delete process.env.IST_GITLAB_HOST;
  delete process.env.IST_SESSION_TOKEN;
  delete process.env.SKIT_REGISTRY_MAPPING;
  process.env.NPM_CONFIG_USERCONFIG = join(home, 'none.npmrc');
  fetchMock = vi.fn(async (url: string) => {
    if (url === 'https://gitlab.com/api/v4/groups/microwiseai') {
      return new Response(JSON.stringify({ id: 110834981 }), { status: 200 });
    }
    return new Response('{"message":"404 Group Not Found"}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

const npmInstalls = () => calls.filter((c) => c.command.startsWith('npm install -g'));

describe('group -> GitLab npm registry URL', () => {
  it('builds the group npm URL', () => {
    expect(buildGitlabGroupNpmUrl('gitlab.com', 42)).toBe('https://gitlab.com/api/v4/groups/42/-/packages/npm/');
  });

  it('resolves name -> id via GET /api/v4/groups/<encoded>, with PRIVATE-TOKEN, cached per run', async () => {
    expect(await resolveGitlabGroupId('gitlab.com', 'microwiseai', 'tok-123456')).toBe(110834981);
    expect(await resolveGitlabGroupId('gitlab.com', 'microwiseai', 'tok-123456')).toBe(110834981);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toEqual({ headers: { 'PRIVATE-TOKEN': 'tok-123456' } });
  });

  it('numeric group needs no lookup; nested path is url-encoded', async () => {
    expect(await resolveGitlabGroupId('gitlab.com', '777', null)).toBe(777);
    await expect(resolveGitlabGroupId('gitlab.com', 'a/b', null)).rejects.toThrow(
      /GitLab group 'a\/b' id lookup failed — HTTP 404 — GET https:\/\/gitlab\.com\/api\/v4\/groups\/a%2Fb/
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('precedence: --group > registry url > registry group', async () => {
    const reg = { '@x': { group: 'microwiseai', url: 'https://declared.test/npm/' } };
    expect(await resolveGitlabDepRegistryUrl('@x', reg, { token: null })).toBe('https://declared.test/npm/');
    expect(await resolveGitlabDepRegistryUrl('@x', reg, { token: null, group: '9' })).toBe(
      'https://gitlab.com/api/v4/groups/9/-/packages/npm/'
    );
    expect(await resolveGitlabDepRegistryUrl('@mwd-tools', REGISTRY, { token: null })).toBe(GROUP_URL);
    expect(await resolveGitlabDepRegistryUrl('@none', {}, { token: null })).toBeUndefined();
  });
});

describe('source propagation', () => {
  it('--source gitlab: { group }-only dep goes gitlab-direct with the token npmrc', async () => {
    const used = await installNpmDeps(DEPS, Object.keys(REGISTRY), REGISTRY, { source: 'gitlab' });
    expect(used).toEqual(['gitlab']);
    const [call] = npmInstalls();
    expect(call.command).toBe('npm install -g @mwd-tools/git-wip@^0.1.0');
    expect(call.npmrc).toContain(`@mwd-tools:registry=${GROUP_URL}`);
    expect(call.npmrc).toContain('//gitlab.com/api/v4/groups/110834981/-/packages/npm/:_authToken=glpat-testtoken123456');
  });

  it('--group override applies to deps', async () => {
    await installNpmDeps(DEPS, [], {}, { source: 'gitlab', group: '555' });
    expect(npmInstalls()[0].npmrc).toContain('@mwd-tools:registry=https://gitlab.com/api/v4/groups/555/-/packages/npm/');
  });

  it('--source gitlab with no known group fails loud (no silent proxy)', async () => {
    await expect(installNpmDeps(DEPS, [], {}, { source: 'gitlab' })).rejects.toThrow(
      /via gitlab: no GitLab group known for scope '@mwd-tools'/
    );
    expect(npmInstalls()).toHaveLength(0);
  });

  it('--source proxy: dep goes via the proxy even with a declared url', async () => {
    const reg = { '@mwd-tools': { group: 'microwiseai', url: GROUP_URL } };
    const used = await installNpmDeps(DEPS, Object.keys(reg), reg, { source: 'proxy' });
    expect(used).toEqual(['proxy']);
    expect(npmInstalls()[0].npmrc).toContain(`@mwd-tools:registry=${PROXY}`);
  });

  it('npmjs-native / source npm deps stay on npmjs under --source gitlab', async () => {
    const used = await installNpmDeps({ '@glpkg/cli': '1.0.0', lodash: { version: '4', source: 'npm' } }, [], {}, {
      source: 'gitlab',
    });
    expect(used).toEqual(['npmjs']);
  });

  it('default + kit route gitlab: deps follow gitlab', async () => {
    const used = await installNpmDeps(DEPS, Object.keys(REGISTRY), REGISTRY, { kitRoute: 'gitlab' });
    expect(used).toEqual(['gitlab']);
  });
});

describe('default chain: proxy 401 -> gitlab retry (TEMP(D5))', () => {
  it('retries gitlab-direct and prints the failed + retry route/URL', async () => {
    behavior = (c) => (c.npmrc?.includes(`@mwd-tools:registry=${PROXY}`) ? npmError(401, `${PROXY}/@mwd-tools%2fgit-wip`) : undefined);
    const messages: string[] = [];
    const used = await installNpmDeps(DEPS, Object.keys(REGISTRY), REGISTRY, {
      kitRoute: 'proxy',
      onProgress: (m) => messages.push(m),
    });
    expect(used).toEqual(['gitlab']);
    expect(npmInstalls()).toHaveLength(2);
    expect(messages[0]).toBe(`npm deps [@mwd-tools/git-wip@^0.1.0] via proxy (${PROXY}/)`);
    const retry = messages.filter((m) => m.startsWith('⚠'));
    expect(retry).toHaveLength(1);
    expect(retry[0]).toContain(`proxy (${PROXY}/) returned HTTP 401`);
    expect(retry[0]).toContain(`retrying via gitlab (${GROUP_URL})`);
  });

  it('no GitLab token -> no retry; error names proxy route + URL and the missing token', async () => {
    delete process.env.GITLAB_TOKEN;
    behavior = () => npmError(401, `${PROXY}/@mwd-tools%2fgit-wip`);
    await expect(installNpmDeps(DEPS, [], REGISTRY, { kitRoute: 'proxy' })).rejects.toThrow(
      /Failed to install npm dependencies \[@mwd-tools\/git-wip@\^0\.1\.0\] via proxy \(https:\/\/proxy\.test\.dev\/\)[\s\S]*HTTP 401[\s\S]*set GITLAB_TOKEN/
    );
    expect(npmInstalls()).toHaveLength(1);
  });

  it('explicit --source proxy never retries', async () => {
    behavior = () => npmError(401, `${PROXY}/@mwd-tools%2fgit-wip`);
    await expect(installNpmDeps(DEPS, [], REGISTRY, { source: 'proxy' })).rejects.toThrow(/via proxy \(/);
    expect(npmInstalls()).toHaveLength(1);
  });

  it('a 404 from the proxy is not retried', async () => {
    behavior = () => npmError(404, `${PROXY}/@mwd-tools%2fgit-wip`);
    await expect(installNpmDeps(DEPS, [], REGISTRY, {})).rejects.toThrow(/via proxy[\s\S]*HTTP 404/);
    expect(npmInstalls()).toHaveLength(1);
  });

  it('retry failure carries BOTH causes, each with route + URL', async () => {
    behavior = (c) =>
      c.npmrc?.includes(PROXY)
        ? npmError(401, `${PROXY}/@mwd-tools%2fgit-wip`)
        : npmError(403, `${GROUP_URL}@mwd-tools%2fgit-wip`);
    const err = await installNpmDeps(DEPS, [], REGISTRY, { onProgress: () => {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/1\) Failed to install npm dependencies .* via proxy \(https:\/\/proxy\.test\.dev\/\)/);
    expect(msg).toMatch(/2\) gitlab retry: Failed to install npm dependencies .* via gitlab \(https:\/\/gitlab\.com\/api\/v4\/groups\/110834981/);
    expect(msg).not.toContain('glpat-testtoken123456');
  });
});
