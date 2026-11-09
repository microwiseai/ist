/**
 * Generic closure walker (W10-1b) driven by STUB adapters (no network — real
 * npm/pypi adapters are Phase-2). Proves the distkit-owned algorithm: transitive
 * expansion, cycle-safety, multi-parent dedup + requestedBy merge, deterministic
 * order, ecosystem selection + fail-loud on a missing adapter.
 */
import { describe, it, expect } from 'vitest';
import { walkClosure, AdapterMissingError } from './walk.js';
import type { ClosureRoot, DeclaredDep, EcosystemAdapter } from './index.js';

/** name -> its transitive deps (version-agnostic stub graph). */
type Graph = Record<string, DeclaredDep[]>;

/** A pure, deterministic stub adapter: spec "^1.2.3"/"1.2.3" -> exact "1.2.3". */
function stubAdapter(ecosystem: string, graph: Graph): EcosystemAdapter {
  return {
    ecosystem,
    parseDependencies: (m) => (m as { deps?: DeclaredDep[] }).deps ?? [],
    resolveVersion: async (_name, spec) => spec.replace(/^\D*/, '') || '0.0.0',
    fetchDependencies: async (name) => graph[name] ?? [],
  };
}

function root(deps: DeclaredDep[], name = 'root'): ClosureRoot {
  return { name, version: '1.0.0', manifest: { deps } };
}
const byName = <T extends { name: string }>(out: T[], name: string): T | undefined =>
  out.find((e) => e.name === name);

describe('walkClosure — linear chain', () => {
  it('expands root -> a -> b -> c with correct isDirect + requestedBy', async () => {
    const graph: Graph = {
      '@x/a': [{ name: '@x/b', spec: '^1.0.0' }],
      '@x/b': [{ name: '@x/c', spec: '^2.0.0' }],
      '@x/c': [],
    };
    const out = await walkClosure(
      [root([{ name: '@x/a', spec: '^1.0.0' }])],
      { npm: stubAdapter('npm', graph) },
    );
    expect(out.map((e) => `${e.name}@${e.version}`)).toEqual(['@x/a@1.0.0', '@x/b@1.0.0', '@x/c@2.0.0']);
    expect(byName(out, '@x/a')).toMatchObject({ isDirect: true, requestedBy: ['root'] });
    expect(byName(out, '@x/b')).toMatchObject({ isDirect: false, requestedBy: ['@x/a'] });
    expect(byName(out, '@x/c')).toMatchObject({ isDirect: false, requestedBy: ['@x/b'] });
    // roots are NOT emitted as entries.
    expect(byName(out, 'root')).toBeUndefined();
  });

  it('maxDepth caps transitive expansion (direct-only at maxDepth=1)', async () => {
    const graph: Graph = { '@x/a': [{ name: '@x/b', spec: '^1.0.0' }], '@x/b': [] };
    const out = await walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm: stubAdapter('npm', graph) }, { maxDepth: 1 });
    expect(out.map((e) => e.name)).toEqual(['@x/a']);
  });
});

describe('walkClosure — diamond (dedup + requestedBy merge)', () => {
  it('a shared transitive dep appears ONCE with both parents merged', async () => {
    const graph: Graph = {
      '@x/a': [{ name: '@x/d', spec: '^1.0.0' }],
      '@x/b': [{ name: '@x/d', spec: '^1.0.0' }],
      '@x/d': [],
    };
    const out = await walkClosure(
      [root([{ name: '@x/a', spec: '^1.0.0' }, { name: '@x/b', spec: '^1.0.0' }])],
      { npm: stubAdapter('npm', graph) },
    );
    // @x/d present exactly once.
    expect(out.filter((e) => e.name === '@x/d')).toHaveLength(1);
    // requestedBy is the merged, deduped, sorted set of both parents.
    expect(byName(out, '@x/d')).toMatchObject({ isDirect: false, requestedBy: ['@x/a', '@x/b'] });
    expect(out.map((e) => e.name)).toEqual(['@x/a', '@x/b', '@x/d']);
  });
});

describe('walkClosure — cycle detection (no infinite loop)', () => {
  it('an A -> B -> A cycle terminates with each node once', async () => {
    const graph: Graph = {
      '@x/a': [{ name: '@x/b', spec: '^1.0.0' }],
      '@x/b': [{ name: '@x/a', spec: '^1.0.0' }], // back-edge
    };
    const out = await walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm: stubAdapter('npm', graph) });
    expect(out.map((e) => e.name)).toEqual(['@x/a', '@x/b']);
    // @x/a is requested by the root AND by @x/b (the back-edge), merged.
    expect(byName(out, '@x/a')).toMatchObject({ requestedBy: ['@x/b', 'root'] });
    // a self-cycle does not list a node as its own parent.
    const self = await walkClosure(
      [root([{ name: '@x/s', spec: '^1.0.0' }])],
      { npm: stubAdapter('npm', { '@x/s': [{ name: '@x/s', spec: '^1.0.0' }] }) },
    );
    expect(self.map((e) => e.name)).toEqual(['@x/s']);
    expect(byName(self, '@x/s')?.requestedBy).toEqual(['root']); // not ['@x/s','root']
  });
});

describe('walkClosure — determinism', () => {
  it('two walks of the same graph produce identical output', async () => {
    const graph: Graph = {
      '@x/a': [{ name: '@x/d', spec: '^1.0.0' }, { name: '@x/c', spec: '^1.0.0' }],
      '@x/b': [{ name: '@x/d', spec: '^1.0.0' }],
      '@x/c': [],
      '@x/d': [],
    };
    const roots = [root([{ name: '@x/b', spec: '^1.0.0' }, { name: '@x/a', spec: '^1.0.0' }])];
    const adapters = { npm: stubAdapter('npm', graph) };
    const a = await walkClosure(roots, adapters);
    const b = await walkClosure(roots, adapters);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    // output is sorted by name@version regardless of enqueue order.
    expect(a.map((e) => e.name)).toEqual(['@x/a', '@x/b', '@x/c', '@x/d']);
  });
});

describe('walkClosure — ecosystem selection + fail-loud', () => {
  it('selects the adapter by ecosystem; a pypi dep uses the pip installer default', async () => {
    const npm = stubAdapter('npm', { '@x/a': [{ name: 'requests', spec: '2.0.0', ecosystem: 'pypi' }] });
    const pypi = stubAdapter('pypi', { requests: [] });
    const out = await walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm, pypi });
    expect(byName(out, '@x/a')?.installer).toBe('npm');
    expect(byName(out, 'requests')?.installer).toBe('pip'); // ECOSYSTEM_INSTALLER: pypi -> pip
  });

  it('throws AdapterMissingError when a needed ecosystem has no adapter', async () => {
    const npm = stubAdapter('npm', { '@x/a': [{ name: 'guava', spec: '30.0', ecosystem: 'java' }] });
    await expect(
      walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm }),
    ).rejects.toBeInstanceOf(AdapterMissingError);
  });

  it('excludes dev deps by default, includes them when includeDev', async () => {
    const graph: Graph = { '@x/a': [{ name: '@x/dev', spec: '^1.0.0', dev: true }], '@x/dev': [] };
    const prod = await walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm: stubAdapter('npm', graph) });
    expect(prod.map((e) => e.name)).toEqual(['@x/a']);
    const withDev = await walkClosure([root([{ name: '@x/a', spec: '^1.0.0' }])], { npm: stubAdapter('npm', graph) }, { includeDev: true });
    expect(withDev.map((e) => e.name)).toEqual(['@x/a', '@x/dev']);
  });
});
