import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resolveRole,
  resolveProfileSessionRole,
  createProfileRoleClassifier,
  legacyProfileClassifier,
  sessionRoleFieldClassifier,
  browserClassifiers,
  PROFILE_ROLE_PRIORITY,
  SESSION_ROLE_FIELD_PRIORITY,
  LEGACY_PROFILE_PRIORITY,
  loadClassifiersFromConfig,
  parseFrontmatter,
  type RegisteredClassifier,
} from './index.js';

// ---- fixtures -------------------------------------------------------------

let profilesDir: string;

/** Write a profile markdown file with the given frontmatter lines. */
function writeProfile(name: string, frontmatter: string[]): void {
  const body = `---\n${frontmatter.join('\n')}\n---\n\nBody of ${name}.\n`;
  writeFileSync(join(profilesDir, `${name}.md`), body, 'utf8');
}

beforeEach(() => {
  profilesDir = mkdtempSync(join(tmpdir(), 'sc-profiles-'));

  // leaf carries sessionRole directly
  writeProfile('leaf-worker', ['name: leaf-worker', 'sessionRole: worker']);

  // shared base carries sessionRole; children inherit via different keys
  writeProfile('worker-base', ['name: worker-base', 'sessionRole: worker']);
  writeProfile('child-extends', [
    'name: child-extends',
    'extends: worker-base',
    'permissionMode: acceptEdits',
  ]);
  writeProfile('child-inherits', [
    'name: child-inherits',
    'profile-inherits: worker-base',
  ]);

  // a profile chain with no sessionRole anywhere
  writeProfile('plain-base', ['name: plain-base']);
  writeProfile('plain-child', ['name: plain-child', 'extends: plain-base']);

  // legacy `tdaRole` key (pre-rename) — must still resolve for back-compat
  writeProfile('legacy-tda-worker', ['name: legacy-tda-worker', 'tdaRole: worker']);
  writeProfile('legacy-tda-base', ['name: legacy-tda-base', 'tdaRole: manager']);
  writeProfile('legacy-tda-child', [
    'name: legacy-tda-child',
    'profile-inherits: legacy-tda-base',
  ]);
  // both keys present — the standard `sessionRole` wins
  writeProfile('both-keys', ['name: both-keys', 'sessionRole: manager', 'tdaRole: worker']);
});

afterEach(() => {
  rmSync(profilesDir, { recursive: true, force: true });
});

/** Build a built-in-equivalent classifier set pointed at the temp profiles. */
function testClassifiers(): RegisteredClassifier[] {
  return [
    {
      name: 'profileRoleClassifier',
      classifier: createProfileRoleClassifier({ profilesDir }),
      priority: PROFILE_ROLE_PRIORITY,
    },
    {
      name: 'legacyProfileClassifier',
      classifier: legacyProfileClassifier,
      priority: LEGACY_PROFILE_PRIORITY,
    },
  ];
}

// ---- frontmatter ----------------------------------------------------------

describe('parseFrontmatter', () => {
  it('parses top-level scalars and skips block values', () => {
    const fm = parseFrontmatter(
      '---\nname: qa-code\nextends: _base\nsessionRole: worker\nallowedTools:\n  - Read\n  - Glob\n---\nbody'
    );
    expect(fm).toEqual({ name: 'qa-code', extends: '_base', sessionRole: 'worker' });
  });

  it('returns null when no frontmatter present', () => {
    expect(parseFrontmatter('# just markdown')).toBeNull();
  });
});

// ---- sessionRole resolution -----------------------------------------------

describe('resolveProfileSessionRole', () => {
  it('resolves sessionRole declared on the leaf', () => {
    expect(resolveProfileSessionRole('leaf-worker', profilesDir)).toBe('worker');
  });

  it('resolves sessionRole inherited via `extends`', () => {
    expect(resolveProfileSessionRole('child-extends', profilesDir)).toBe('worker');
  });

  it('resolves sessionRole inherited via `profile-inherits`', () => {
    expect(resolveProfileSessionRole('child-inherits', profilesDir)).toBe('worker');
  });

  it('returns undefined when no sessionRole anywhere in the chain', () => {
    expect(resolveProfileSessionRole('plain-child', profilesDir)).toBeUndefined();
  });

  it('returns undefined for a missing profile file', () => {
    expect(resolveProfileSessionRole('does-not-exist', profilesDir)).toBeUndefined();
  });

  // Back-compat: the legacy `tdaRole` key must still resolve until the rename has
  // propagated to every producer / installed profile.
  it('resolves the legacy `tdaRole` key on the leaf', () => {
    expect(resolveProfileSessionRole('legacy-tda-worker', profilesDir)).toBe('worker');
  });

  it('resolves the legacy `tdaRole` key inherited through the chain', () => {
    expect(resolveProfileSessionRole('legacy-tda-child', profilesDir)).toBe('manager');
  });

  it('prefers the standard `sessionRole` over the legacy `tdaRole` when both present', () => {
    expect(resolveProfileSessionRole('both-keys', profilesDir)).toBe('manager');
  });
});

// ---- resolveRole (full stack) ---------------------------------------------

describe('resolveRole', () => {
  const classifiers = () => testClassifiers();

  it('returns role worker for sessionRole on leaf', () => {
    expect(resolveRole({ profile: 'leaf-worker' }, classifiers())).toBe('worker');
  });

  it('returns role worker for sessionRole inherited via extends', () => {
    expect(resolveRole({ profile: 'child-extends' }, classifiers())).toBe('worker');
  });

  it('returns role worker for sessionRole inherited via profile-inherits', () => {
    expect(resolveRole({ profile: 'child-inherits' }, classifiers())).toBe('worker');
  });

  it('falls back to legacy mapping for tda-worker', () => {
    expect(resolveRole({ profile: 'tda-worker' }, classifiers())).toBe('worker');
  });

  it('falls back to legacy mapping for tda-manager', () => {
    expect(resolveRole({ profile: 'tda-manager' }, classifiers())).toBe('manager');
  });

  it('returns undefined for an unknown profile', () => {
    expect(resolveRole({ profile: 'totally-unknown' }, classifiers())).toBeUndefined();
  });

  it('returns undefined when session has no profile', () => {
    expect(resolveRole({}, classifiers())).toBeUndefined();
  });

  it('prefers the higher-priority classifier when several match', () => {
    // A high-priority custom classifier overrides the legacy mapping.
    const custom: RegisteredClassifier[] = [
      { name: 'override', classifier: () => ({ sessionRole: 'supervisor', priority: 999 }), priority: 999 },
      ...testClassifiers(),
    ];
    expect(resolveRole({ profile: 'tda-worker' }, custom)).toBe('supervisor');
  });

  it('does not throw when a classifier throws (fail-soft)', () => {
    const boom: RegisteredClassifier[] = [
      {
        name: 'boom',
        classifier: () => {
          throw new Error('classifier exploded');
        },
        priority: 1000,
      },
      ...testClassifiers(),
    ];
    expect(() => resolveRole({ profile: 'leaf-worker' }, boom)).not.toThrow();
    expect(resolveRole({ profile: 'leaf-worker' }, boom)).toBe('worker');
  });
});

// ---- browser-safe field classifier ----------------------------------------

describe('sessionRoleFieldClassifier', () => {
  it('reads a pre-resolved sessionRole field off the session', () => {
    expect(sessionRoleFieldClassifier({ sessionRole: 'worker' })).toEqual({ sessionRole: 'worker' });
    expect(sessionRoleFieldClassifier({ sessionRole: 'manager' })).toEqual({ sessionRole: 'manager' });
  });

  it('abstains when no sessionRole present', () => {
    expect(sessionRoleFieldClassifier({ profile: 'qa-code' })).toBeNull();
    expect(sessionRoleFieldClassifier({})).toBeNull();
  });

  // Back-compat: the currently-deployed detector still stamps `tdaRole`.
  it('reads the legacy `tdaRole` field off the session', () => {
    expect(sessionRoleFieldClassifier({ tdaRole: 'worker' })).toEqual({ sessionRole: 'worker' });
    expect(sessionRoleFieldClassifier({ tdaRole: 'manager' })).toEqual({ sessionRole: 'manager' });
  });

  it('prefers the standard `sessionRole` over the legacy `tdaRole`', () => {
    expect(sessionRoleFieldClassifier({ sessionRole: 'manager', tdaRole: 'worker' })).toEqual({
      sessionRole: 'manager',
    });
  });
});

describe('browserClassifiers (no filesystem)', () => {
  const set = () => browserClassifiers();

  it('exposes field + legacy classifiers ordered by priority', () => {
    const regs = set();
    expect(regs.map((r) => r.name)).toEqual([
      'sessionRoleFieldClassifier',
      'legacyProfileClassifier',
    ]);
    expect(regs[0].priority).toBe(SESSION_ROLE_FIELD_PRIORITY);
    expect(regs[1].priority).toBe(LEGACY_PROFILE_PRIORITY);
  });

  it('classifies a stamped qa-code session as worker', () => {
    expect(resolveRole({ profile: 'qa-code', sessionRole: 'worker' }, set())).toBe('worker');
  });

  it('falls back to legacy for plain tda-worker / tda-manager (no sessionRole)', () => {
    expect(resolveRole({ profile: 'tda-worker' }, set())).toBe('worker');
    expect(resolveRole({ profile: 'tda-manager' }, set())).toBe('manager');
  });

  it('returns undefined for an unknown, unstamped session', () => {
    expect(resolveRole({ profile: 'qa-code' }, set())).toBeUndefined();
  });
});

// ---- config loader (fail-soft) --------------------------------------------

describe('loadClassifiersFromConfig', () => {
  const noopLogger = () => {};
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'sc-config-'));
  });
  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  it('does not throw and returns [] for a missing config file', async () => {
    const missing = join(configDir, 'nope.json');
    await expect(
      loadClassifiersFromConfig(missing, { register: false, logger: noopLogger })
    ).resolves.toEqual([]);
  });

  it('does not throw and returns [] for broken JSON config', async () => {
    const broken = join(configDir, 'classifiers.json');
    writeFileSync(broken, '{ this is not valid json );', 'utf8');
    await expect(
      loadClassifiersFromConfig(broken, { register: false, logger: noopLogger })
    ).resolves.toEqual([]);
  });

  it('skips an unresolvable plugin without throwing', async () => {
    const cfg = join(configDir, 'classifiers.json');
    writeFileSync(
      cfg,
      JSON.stringify({ classifiers: ['@definitely/not-installed-classifier'] }),
      'utf8'
    );
    await expect(
      loadClassifiersFromConfig(cfg, { register: false, logger: noopLogger })
    ).resolves.toEqual([]);
  });

  it('loads a valid local plugin and the resolver picks it up', async () => {
    // Write a plugin module that classifies a custom profile.
    const pluginPath = join(configDir, 'my-plugin.mjs');
    writeFileSync(
      pluginPath,
      [
        'export const priority = 500;',
        "export const classifier = (s) => s.profile === 'custom-x' ? { sessionRole: 'special' } : null;",
      ].join('\n'),
      'utf8'
    );
    const cfg = join(configDir, 'classifiers.json');
    writeFileSync(cfg, JSON.stringify({ classifiers: [pluginPath] }), 'utf8');

    const loaded = await loadClassifiersFromConfig(cfg, {
      register: false,
      logger: noopLogger,
    });
    expect(loaded).toHaveLength(1);
    expect(loaded[0].priority).toBe(500);

    const set = [...loaded, ...testClassifiers()];
    expect(resolveRole({ profile: 'custom-x' }, set)).toBe('special');
  });
});
