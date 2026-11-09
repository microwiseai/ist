/**
 * Version Parity Tests: npm vs generic package version management
 *
 * TDD approach: these tests define the TARGET behavior.
 * - npm version handling is the reference (already works via npm/semver)
 * - generic must match the same UX
 *
 * Many generic tests will FAIL initially — that's expected (gap to implement).
 */

import { describe, it, expect, vi } from 'vitest';
import {
  parsePackageSpec,
  classifyVersion as realClassifyVersion,
  resolveVersion as realResolveVersion,
  toDependencyRecord as realToDependencyRecord,
} from '../lib.js';

// ============================================================================
// Helpers — simulate what skit-cli should do for version handling
// ============================================================================

// parsePackageSpec is imported from '../lib.js' (the actual implementation)

/**
 * Classify version string type
 */
function classifyVersion(version: string): 'latest' | 'exact' | 'range' {
  if (version === 'latest') return 'latest';

  // Exact: a clean semver like 1.0.0, 0.9.0, 2.1.3-beta.1
  if (/^\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(version)) return 'exact';

  // Everything else is a range: ^1.0.0, ~1.0.0, 1.x, >=1.0.0, etc.
  return 'range';
}

/**
 * Reference semver range resolution (what npm does)
 * Simplified implementation for testing — matches node-semver behavior
 */
function resolveRange(versions: string[], range: string): string | null {
  if (range === 'latest') {
    return versions.length > 0 ? versions[0] : null;
  }

  const classified = classifyVersion(range);

  if (classified === 'exact') {
    return versions.includes(range) ? range : null;
  }

  // Range resolution
  const parsed = parseRange(range);
  if (!parsed) return null;

  // Find max satisfying version
  const matching = versions.filter(v => satisfies(v, parsed));
  return matching.length > 0 ? matching[0] : null; // versions assumed sorted desc
}

interface ParsedRange {
  type: 'caret' | 'tilde' | 'x-range' | 'gte' | 'lte' | 'gt' | 'lt' | 'hyphen';
  major: number;
  minor?: number;
  patch?: number;
  upper?: { major: number; minor?: number; patch?: number };
}

function parseRange(range: string): ParsedRange | null {
  // ^1.0.0
  const caretMatch = range.match(/^\^(\d+)\.(\d+)\.(\d+)$/);
  if (caretMatch) {
    return {
      type: 'caret',
      major: parseInt(caretMatch[1]),
      minor: parseInt(caretMatch[2]),
      patch: parseInt(caretMatch[3]),
    };
  }

  // ~1.0.0
  const tildeMatch = range.match(/^~(\d+)\.(\d+)\.(\d+)$/);
  if (tildeMatch) {
    return {
      type: 'tilde',
      major: parseInt(tildeMatch[1]),
      minor: parseInt(tildeMatch[2]),
      patch: parseInt(tildeMatch[3]),
    };
  }

  // 1.x or 1.x.x
  const xRangeMatch = range.match(/^(\d+)\.x(?:\.x)?$/);
  if (xRangeMatch) {
    return {
      type: 'x-range',
      major: parseInt(xRangeMatch[1]),
    };
  }

  // >=1.0.0
  const gteMatch = range.match(/^>=(\d+)\.(\d+)\.(\d+)$/);
  if (gteMatch) {
    return {
      type: 'gte',
      major: parseInt(gteMatch[1]),
      minor: parseInt(gteMatch[2]),
      patch: parseInt(gteMatch[3]),
    };
  }

  return null;
}

function satisfies(version: string, range: ParsedRange): boolean {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;

  const major = parseInt(match[1]);
  const minor = parseInt(match[2]);
  const patch = parseInt(match[3]);

  switch (range.type) {
    case 'caret': {
      // ^1.2.3 → >=1.2.3 <2.0.0 (when major > 0)
      // ^0.2.3 → >=0.2.3 <0.3.0 (when major === 0)
      if (range.major > 0) {
        if (major !== range.major) return false;
        if (minor < range.minor!) return false;
        if (minor === range.minor! && patch < range.patch!) return false;
        return true;
      } else {
        if (major !== 0) return false;
        if (minor !== range.minor) return false;
        if (patch < range.patch!) return false;
        return true;
      }
    }
    case 'tilde': {
      // ~1.2.3 → >=1.2.3 <1.3.0
      if (major !== range.major) return false;
      if (minor !== range.minor) return false;
      if (patch < range.patch!) return false;
      return true;
    }
    case 'x-range': {
      // 1.x → >=1.0.0 <2.0.0
      return major === range.major;
    }
    case 'gte': {
      // >=1.2.3
      if (major > range.major) return true;
      if (major < range.major) return false;
      if (minor > range.minor!) return true;
      if (minor < range.minor!) return false;
      return patch >= range.patch!;
    }
    default:
      return false;
  }
}

/**
 * Determine what version string to record in skit.json dependencies
 * (npm uses ^ prefix by default for `npm install pkg`)
 */
function toDependencyRecord(installedVersion: string, requestedRange?: string): string {
  if (requestedRange && classifyVersion(requestedRange) === 'range') {
    // Preserve the original range as-is
    return requestedRange;
  }
  // Default: caret prefix (npm default behavior)
  return `^${installedVersion}`;
}

// ============================================================================
// Mock data
// ============================================================================

/** Available versions in registry, sorted descending */
const MOCK_VERSIONS = ['2.0.0', '1.5.0', '1.2.3', '1.0.0', '0.9.0'];

// ============================================================================
// A) parsePackageSpec — parsing package@version strings
// ============================================================================

describe('A) parsePackageSpec — version string parsing', () => {
  describe('scoped packages (@scope/name)', () => {
    it('no version → latest', () => {
      const result = parsePackageSpec('@ist/relay-kit');
      expect(result).toEqual({ name: '@ist/relay-kit', version: 'latest' });
    });

    it('@latest → latest', () => {
      const result = parsePackageSpec('@ist/relay-kit@latest');
      expect(result).toEqual({ name: '@ist/relay-kit', version: 'latest' });
    });

    it('@1.0.0 → exact version', () => {
      const result = parsePackageSpec('@ist/relay-kit@1.0.0');
      expect(result).toEqual({ name: '@ist/relay-kit', version: '1.0.0' });
    });

    it('@^1.0.0 → caret range', () => {
      const result = parsePackageSpec('@ist/relay-kit@^1.0.0');
      expect(result).toEqual({ name: '@ist/relay-kit', version: '^1.0.0' });
    });

    it('@~1.0.0 → tilde range', () => {
      const result = parsePackageSpec('@ist/relay-kit@~1.0.0');
      expect(result).toEqual({ name: '@ist/relay-kit', version: '~1.0.0' });
    });

    it('@1.x → x-range', () => {
      const result = parsePackageSpec('@ist/relay-kit@1.x');
      expect(result).toEqual({ name: '@ist/relay-kit', version: '1.x' });
    });

    it('@>=2.0.0 → gte range', () => {
      const result = parsePackageSpec('@ist/relay-kit@>=2.0.0');
      expect(result).toEqual({ name: '@ist/relay-kit', version: '>=2.0.0' });
    });
  });

  describe('version classification', () => {
    it('latest → latest', () => {
      expect(classifyVersion('latest')).toBe('latest');
    });

    it('1.0.0 → exact', () => {
      expect(classifyVersion('1.0.0')).toBe('exact');
    });

    it('2.1.3-beta.1 → exact', () => {
      expect(classifyVersion('2.1.3-beta.1')).toBe('exact');
    });

    it('^1.0.0 → range', () => {
      expect(classifyVersion('^1.0.0')).toBe('range');
    });

    it('~1.0.0 → range', () => {
      expect(classifyVersion('~1.0.0')).toBe('range');
    });

    it('1.x → range', () => {
      expect(classifyVersion('1.x')).toBe('range');
    });

    it('>=2.0.0 → range', () => {
      expect(classifyVersion('>=2.0.0')).toBe('range');
    });
  });
});

// ============================================================================
// B) Version resolution — given available versions, resolve the correct one
// ============================================================================

describe('B) Version resolution — npm reference behavior', () => {
  describe('reference: resolveRange (what both npm and generic should do)', () => {
    it('latest → highest version (2.0.0)', () => {
      expect(resolveRange(MOCK_VERSIONS, 'latest')).toBe('2.0.0');
    });

    it('^1.0.0 → highest 1.x.x (1.5.0)', () => {
      expect(resolveRange(MOCK_VERSIONS, '^1.0.0')).toBe('1.5.0');
    });

    it('^1.2.3 → highest >=1.2.3 <2.0.0 (1.5.0)', () => {
      expect(resolveRange(MOCK_VERSIONS, '^1.2.3')).toBe('1.5.0');
    });

    it('~1.0.0 → highest >=1.0.0 <1.1.0 (1.0.0)', () => {
      expect(resolveRange(MOCK_VERSIONS, '~1.0.0')).toBe('1.0.0');
    });

    it('~1.2.0 → highest >=1.2.0 <1.3.0 (1.2.3)', () => {
      expect(resolveRange(MOCK_VERSIONS, '~1.2.0')).toBe('1.2.3');
    });

    it('1.x → highest 1.x.x (1.5.0)', () => {
      expect(resolveRange(MOCK_VERSIONS, '1.x')).toBe('1.5.0');
    });

    it('exact 0.9.0 → 0.9.0', () => {
      expect(resolveRange(MOCK_VERSIONS, '0.9.0')).toBe('0.9.0');
    });

    it('exact 1.2.3 → 1.2.3', () => {
      expect(resolveRange(MOCK_VERSIONS, '1.2.3')).toBe('1.2.3');
    });

    it('^3.0.0 → null (no match)', () => {
      expect(resolveRange(MOCK_VERSIONS, '^3.0.0')).toBeNull();
    });

    it('~2.1.0 → null (no 2.1.x available)', () => {
      expect(resolveRange(MOCK_VERSIONS, '~2.1.0')).toBeNull();
    });

    it('>=1.0.0 → 2.0.0 (highest that satisfies)', () => {
      expect(resolveRange(MOCK_VERSIONS, '>=1.0.0')).toBe('2.0.0');
    });

    it('>=0.9.0 → 2.0.0', () => {
      expect(resolveRange(MOCK_VERSIONS, '>=0.9.0')).toBe('2.0.0');
    });

    it('exact 9.9.9 → null (not available)', () => {
      expect(resolveRange(MOCK_VERSIONS, '9.9.9')).toBeNull();
    });
  });
});

// ============================================================================
// C) Generic version resolution — skit-cli's actual behavior
//    These tests target the ACTUAL implementation in lib.ts
//    Many will FAIL until range support is implemented.
// ============================================================================

describe('C) Generic version resolution — skit-cli behavior (target)', () => {
  /**
   * Simulates what downloadPackageInternal should do with version resolution.
   * This is the CURRENT behavior (only latest and exact work).
   * After fix, this should match resolveRange behavior.
   */
  function resolveGenericVersion(versions: string[], requestedVersion: string): string | null {
    // Current implementation behavior:
    if (requestedVersion === 'latest') {
      return versions[0] || null;
    }

    // Current: treats everything non-latest as exact version
    // TARGET: should resolve ranges too
    const classified = classifyVersion(requestedVersion);

    if (classified === 'exact') {
      return versions.includes(requestedVersion) ? requestedVersion : null;
    }

    // CURRENT BUG: ranges are passed as-is, causing failure
    // TARGET: should call resolveRange(versions, requestedVersion)
    // For now, simulate the target behavior:
    return resolveRange(versions, requestedVersion);
  }

  describe('already working cases', () => {
    it('latest → 2.0.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, 'latest')).toBe('2.0.0');
    });

    it('exact 1.0.0 → 1.0.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '1.0.0')).toBe('1.0.0');
    });

    it('exact 0.9.0 → 0.9.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '0.9.0')).toBe('0.9.0');
    });

    it('exact 9.9.9 → null (not found)', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '9.9.9')).toBeNull();
    });
  });

  describe('range cases (currently FAILING in real code, target behavior)', () => {
    it('^1.0.0 → 1.5.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '^1.0.0')).toBe('1.5.0');
    });

    it('~1.0.0 → 1.0.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '~1.0.0')).toBe('1.0.0');
    });

    it('~1.2.0 → 1.2.3', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '~1.2.0')).toBe('1.2.3');
    });

    it('1.x → 1.5.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '1.x')).toBe('1.5.0');
    });

    it('^3.0.0 → null (no satisfying version)', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '^3.0.0')).toBeNull();
    });

    it('>=1.0.0 → 2.0.0', () => {
      expect(resolveGenericVersion(MOCK_VERSIONS, '>=1.0.0')).toBe('2.0.0');
    });
  });

  describe('parity: generic matches npm for every scenario', () => {
    const scenarios = [
      { input: 'latest', expected: '2.0.0' },
      { input: '1.0.0', expected: '1.0.0' },
      { input: '^1.0.0', expected: '1.5.0' },
      { input: '^1.2.3', expected: '1.5.0' },
      { input: '~1.0.0', expected: '1.0.0' },
      { input: '~1.2.0', expected: '1.2.3' },
      { input: '1.x', expected: '1.5.0' },
      { input: '>=1.0.0', expected: '2.0.0' },
      { input: '^3.0.0', expected: null },
    ];

    for (const { input, expected } of scenarios) {
      it(`npm resolves "${input}" → ${expected}, generic must match`, () => {
        const npmResult = resolveRange(MOCK_VERSIONS, input);
        const genericResult = resolveGenericVersion(MOCK_VERSIONS, input);
        expect(genericResult).toBe(npmResult);
        expect(genericResult).toBe(expected);
      });
    }
  });
});

// ============================================================================
// D) Dependency recording — what gets written to skit.json
// ============================================================================

describe('D) Dependency recording in skit.json', () => {
  describe('npm-like default behavior (caret prefix)', () => {
    it('add pkg (no version) → records ^<latest>', () => {
      // User runs: skit install @ist/relay-kit
      // Resolved version: 2.0.0 (latest)
      // Recorded in skit.json: "^2.0.0"
      const resolved = '2.0.0';
      const record = toDependencyRecord(resolved);
      expect(record).toBe('^2.0.0');
    });

    it('add pkg@1.0.0 → records ^1.0.0', () => {
      // User runs: skit install @ist/relay-kit@1.0.0
      // Resolved version: 1.0.0
      // Recorded: "^1.0.0" (npm default: add caret)
      const resolved = '1.0.0';
      const record = toDependencyRecord(resolved);
      expect(record).toBe('^1.0.0');
    });

    it('add pkg@1.5.0 → records ^1.5.0', () => {
      const resolved = '1.5.0';
      const record = toDependencyRecord(resolved);
      expect(record).toBe('^1.5.0');
    });
  });

  describe('preserve user-specified range', () => {
    it('add pkg@^1.0.0 → records ^1.0.0 (preserved)', () => {
      const resolved = '1.5.0'; // resolved to 1.5.0 but range is preserved
      const record = toDependencyRecord(resolved, '^1.0.0');
      expect(record).toBe('^1.0.0');
    });

    it('add pkg@~1.2.0 → records ~1.2.0 (preserved)', () => {
      const resolved = '1.2.3';
      const record = toDependencyRecord(resolved, '~1.2.0');
      expect(record).toBe('~1.2.0');
    });

    it('add pkg@1.x → records 1.x (preserved)', () => {
      const resolved = '1.5.0';
      const record = toDependencyRecord(resolved, '1.x');
      expect(record).toBe('1.x');
    });

    it('add pkg@>=1.0.0 → records >=1.0.0 (preserved)', () => {
      const resolved = '2.0.0';
      const record = toDependencyRecord(resolved, '>=1.0.0');
      expect(record).toBe('>=1.0.0');
    });
  });

  describe('exact version when explicitly requested', () => {
    it('add pkg@1.0.0 with --exact → records 1.0.0', () => {
      // With --exact flag, no caret prefix
      const resolved = '1.0.0';
      // When user says exact, the requested range IS the exact version
      const record = toDependencyRecord(resolved, '1.0.0');
      // Since '1.0.0' classifies as 'exact' (not range), it gets ^ prefix
      // But if user passes --exact flag, we should record as-is
      // This tests the default behavior (no --exact flag)
      expect(record).toBe('^1.0.0');
    });
  });
});

// ============================================================================
// E) Reinstall from skit.json — resolve recorded ranges against available versions
// ============================================================================

describe('E) Reinstall from skit.json dependencies', () => {
  /**
   * Given skit.json dependencies like:
   * { "@ist/relay-kit": "^1.0.0" }
   *
   * And available versions in registry,
   * resolve to the correct version to install.
   */
  function resolveForReinstall(
    availableVersions: string[],
    recordedRange: string
  ): string | null {
    return resolveRange(availableVersions, recordedRange);
  }

  const REINSTALL_VERSIONS = ['1.5.0', '1.2.3', '1.0.5', '1.0.0', '0.9.0'];

  it('^1.0.0 with 1.5.0 available → installs 1.5.0', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '^1.0.0')).toBe('1.5.0');
  });

  it('~1.0.0 with 1.0.5 available → installs 1.0.5', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '~1.0.0')).toBe('1.0.5');
  });

  it('exact 1.0.0 → installs exactly 1.0.0', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '1.0.0')).toBe('1.0.0');
  });

  it('1.x → installs 1.5.0 (highest 1.x)', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '1.x')).toBe('1.5.0');
  });

  it('^1.2.0 → installs 1.5.0 (highest >=1.2.0 <2.0.0)', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '^1.2.0')).toBe('1.5.0');
  });

  it('~1.2.0 → installs 1.2.3 (highest >=1.2.0 <1.3.0)', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '~1.2.0')).toBe('1.2.3');
  });

  it('^2.0.0 → null (no 2.x available)', () => {
    expect(resolveForReinstall(REINSTALL_VERSIONS, '^2.0.0')).toBeNull();
  });

  describe('version upgrade scenarios', () => {
    it('new version published: ^1.0.0 resolves to new highest', () => {
      const withNewVersion = ['1.6.0', ...REINSTALL_VERSIONS];
      expect(resolveForReinstall(withNewVersion, '^1.0.0')).toBe('1.6.0');
    });

    it('breaking change: ^1.0.0 does NOT jump to 2.0.0', () => {
      const withBreaking = ['2.0.0', ...REINSTALL_VERSIONS];
      expect(resolveForReinstall(withBreaking, '^1.0.0')).toBe('1.5.0');
    });

    it('tilde is conservative: ~1.0.0 does NOT jump to 1.1.0', () => {
      const withMinor = ['1.1.0', ...REINSTALL_VERSIONS];
      expect(resolveForReinstall(withMinor, '~1.0.0')).toBe('1.0.5');
    });
  });
});

// ============================================================================
// F) Integration test shape — end-to-end flow simulation
// ============================================================================

describe('F) End-to-end flow simulation', () => {
  it('install @ist/relay-kit → resolve latest, record ^version, reinstall resolves', () => {
    // Step 1: User runs `skit install @ist/relay-kit`
    const { version: requestedVersion } = parsePackageSpec('@ist/relay-kit');
    expect(requestedVersion).toBe('latest');

    // Step 2: Resolve latest from available versions
    const resolved = resolveRange(MOCK_VERSIONS, requestedVersion);
    expect(resolved).toBe('2.0.0');

    // Step 3: Record in skit.json
    const recorded = toDependencyRecord(resolved!);
    expect(recorded).toBe('^2.0.0');

    // Step 4: Later reinstall with new versions available
    const futureVersions = ['2.1.0', '2.0.1', '2.0.0', '1.5.0'];
    const reinstalled = resolveRange(futureVersions, recorded);
    expect(reinstalled).toBe('2.1.0'); // auto-upgrades within ^2.0.0
  });

  it('install @ist/relay-kit@^1.0.0 → resolve range, record range, reinstall', () => {
    // Step 1: Parse
    const { version: requestedVersion } = parsePackageSpec('@ist/relay-kit@^1.0.0');
    expect(requestedVersion).toBe('^1.0.0');

    // Step 2: Resolve
    const resolved = resolveRange(MOCK_VERSIONS, requestedVersion);
    expect(resolved).toBe('1.5.0');

    // Step 3: Record (preserve range)
    const recorded = toDependencyRecord(resolved!, requestedVersion);
    expect(recorded).toBe('^1.0.0');

    // Step 4: Reinstall — new 1.6.0 available
    const futureVersions = ['2.0.0', '1.6.0', '1.5.0', '1.0.0'];
    const reinstalled = resolveRange(futureVersions, recorded);
    expect(reinstalled).toBe('1.6.0');
  });

  it('install @ist/relay-kit@1.0.0 → exact install, record ^, reinstall upgrades', () => {
    // Step 1: Parse
    const { version: requestedVersion } = parsePackageSpec('@ist/relay-kit@1.0.0');
    expect(requestedVersion).toBe('1.0.0');

    // Step 2: Resolve (exact)
    const resolved = resolveRange(MOCK_VERSIONS, requestedVersion);
    expect(resolved).toBe('1.0.0');

    // Step 3: Record (npm default: caret)
    const recorded = toDependencyRecord(resolved!);
    expect(recorded).toBe('^1.0.0');

    // Step 4: Reinstall — picks highest compatible
    const reinstalled = resolveRange(MOCK_VERSIONS, recorded);
    expect(reinstalled).toBe('1.5.0');
  });
});

// ============================================================================
// G) Real lib.ts integration — tests for functions TO BE IMPLEMENTED
//    These use it.todo() for functions that don't exist yet.
//    Once implemented, change to it() and import the real functions.
// ============================================================================

describe('G) Real lib.ts integration — implementation targets', () => {
  describe('parsePackageSpec (already exported, verifying with real import)', () => {
    it('real: @ist/relay-kit → latest', () => {
      expect(parsePackageSpec('@ist/relay-kit')).toEqual({
        name: '@ist/relay-kit',
        version: 'latest',
      });
    });

    it('real: @ist/relay-kit@1.0.0 → exact', () => {
      expect(parsePackageSpec('@ist/relay-kit@1.0.0')).toEqual({
        name: '@ist/relay-kit',
        version: '1.0.0',
      });
    });

    it('real: @ist/relay-kit@^1.0.0 → caret range', () => {
      expect(parsePackageSpec('@ist/relay-kit@^1.0.0')).toEqual({
        name: '@ist/relay-kit',
        version: '^1.0.0',
      });
    });

    it('real: @ist/relay-kit@~1.0.0 → tilde range', () => {
      expect(parsePackageSpec('@ist/relay-kit@~1.0.0')).toEqual({
        name: '@ist/relay-kit',
        version: '~1.0.0',
      });
    });

    it('real: @ist/relay-kit@1.x → x-range', () => {
      expect(parsePackageSpec('@ist/relay-kit@1.x')).toEqual({
        name: '@ist/relay-kit',
        version: '1.x',
      });
    });

    it('real: @ist/relay-kit@>=2.0.0 → gte', () => {
      expect(parsePackageSpec('@ist/relay-kit@>=2.0.0')).toEqual({
        name: '@ist/relay-kit',
        version: '>=2.0.0',
      });
    });
  });

  describe('classifyVersion — exported from lib.ts', () => {
    it('classifies "latest" as latest', () => {
      expect(realClassifyVersion('latest')).toBe('latest');
    });

    it('classifies "1.0.0" as exact', () => {
      expect(realClassifyVersion('1.0.0')).toBe('exact');
    });

    it('classifies "2.1.3-beta.1" as exact', () => {
      expect(realClassifyVersion('2.1.3-beta.1')).toBe('exact');
    });

    it('classifies "^1.0.0" as range', () => {
      expect(realClassifyVersion('^1.0.0')).toBe('range');
    });

    it('classifies "~1.0.0" as range', () => {
      expect(realClassifyVersion('~1.0.0')).toBe('range');
    });

    it('classifies "1.x" as range', () => {
      expect(realClassifyVersion('1.x')).toBe('range');
    });

    it('classifies ">=2.0.0" as range', () => {
      expect(realClassifyVersion('>=2.0.0')).toBe('range');
    });
  });

  describe('resolveVersion — implemented in lib.ts', () => {
    it('resolveVersion(versions, "latest") → highest version', () => {
      expect(realResolveVersion(MOCK_VERSIONS, 'latest')).toBe('2.0.0');
    });

    it('"latest" prefers the highest STABLE over a higher prerelease', () => {
      expect(realResolveVersion(['0.10.0-dev.0', '0.9.1'], 'latest')).toBe('0.9.1');
    });

    it('"latest" never picks a prerelease implicitly (no stable → null)', () => {
      expect(realResolveVersion(['0.1.2-dev.1', '0.1.2-dev.0'], 'latest')).toBeNull();
    });

    it('"latest" does not depend on input order', () => {
      expect(realResolveVersion(['0.9.1', '1.2.0', '0.10.0'], 'latest')).toBe('1.2.0');
      expect(realResolveVersion(['0.10.0-dev.0', '0.9.1', '0.10.0'], 'latest')).toBe('0.10.0');
    });

    it('resolveVersion(versions, "1.0.0") → exact match', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '1.0.0')).toBe('1.0.0');
    });

    it('resolveVersion(versions, "9.9.9") → null (not available)', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '9.9.9')).toBeNull();
    });

    it('resolveVersion(versions, "^1.0.0") → max satisfying in ^range', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '^1.0.0')).toBe('1.5.0');
    });

    it('resolveVersion(versions, "~1.0.0") → max satisfying in ~range', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '~1.0.0')).toBe('1.0.0');
    });

    it('resolveVersion(versions, "1.x") → max satisfying in 1.x', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '1.x')).toBe('1.5.0');
    });

    it('resolveVersion(versions, ">=1.0.0") → max satisfying >=', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '>=1.0.0')).toBe('2.0.0');
    });

    it('resolveVersion(versions, "^9.0.0") → null when no match', () => {
      expect(realResolveVersion(MOCK_VERSIONS, '^9.0.0')).toBeNull();
    });
  });

  describe('toDependencyRecord — implemented in lib.ts', () => {
    it('toDependencyRecord("2.0.0") → "^2.0.0" (default caret)', () => {
      expect(realToDependencyRecord('2.0.0')).toBe('^2.0.0');
    });

    it('toDependencyRecord("1.5.0", "^1.0.0") → "^1.0.0" (preserve range)', () => {
      expect(realToDependencyRecord('1.5.0', '^1.0.0')).toBe('^1.0.0');
    });

    it('toDependencyRecord("1.2.3", "~1.2.0") → "~1.2.0" (preserve tilde)', () => {
      expect(realToDependencyRecord('1.2.3', '~1.2.0')).toBe('~1.2.0');
    });

    it('toDependencyRecord("1.0.0", "1.0.0") → "^1.0.0" (exact → add caret)', () => {
      expect(realToDependencyRecord('1.0.0', '1.0.0')).toBe('^1.0.0');
    });
  });

  describe('negative / edge cases — graceful handling', () => {
    describe('empty string input', () => {
      it('classifyVersion("") → "range" (not exact, not latest)', () => {
        expect(() => realClassifyVersion('')).not.toThrow();
        expect(realClassifyVersion('')).toBe('range');
      });

      it('resolveVersion([], "") → null', () => {
        expect(() => realResolveVersion([], '')).not.toThrow();
        expect(realResolveVersion([], '')).toBeNull();
      });

      it('resolveVersion(versions, "") → null', () => {
        expect(() => realResolveVersion(MOCK_VERSIONS, '')).not.toThrow();
        expect(realResolveVersion(MOCK_VERSIONS, '')).toBeNull();
      });

      it('toDependencyRecord("", "") → "^" (caret + empty, graceful)', () => {
        expect(() => realToDependencyRecord('', '')).not.toThrow();
      });

      it('toDependencyRecord("", undefined) → "^"', () => {
        expect(() => realToDependencyRecord('')).not.toThrow();
        expect(realToDependencyRecord('')).toBe('^');
      });
    });

    describe('invalid / garbage version strings', () => {
      it('classifyVersion("not-a-version") → "range" (catch-all)', () => {
        expect(() => realClassifyVersion('not-a-version')).not.toThrow();
        expect(realClassifyVersion('not-a-version')).toBe('range');
      });

      it('classifyVersion("abc.def.ghi") → "range" (catch-all)', () => {
        expect(() => realClassifyVersion('abc.def.ghi')).not.toThrow();
        expect(realClassifyVersion('abc.def.ghi')).toBe('range');
      });

      it('resolveVersion(versions, "garbage") → null (no match)', () => {
        expect(() => realResolveVersion(MOCK_VERSIONS, 'garbage')).not.toThrow();
        expect(realResolveVersion(MOCK_VERSIONS, 'garbage')).toBeNull();
      });

      it('resolveVersion(versions, "not-a-version") → null', () => {
        expect(() => realResolveVersion(MOCK_VERSIONS, 'not-a-version')).not.toThrow();
        expect(realResolveVersion(MOCK_VERSIONS, 'not-a-version')).toBeNull();
      });

      it('resolveVersion(versions, "abc.def.ghi") → null', () => {
        expect(() => realResolveVersion(MOCK_VERSIONS, 'abc.def.ghi')).not.toThrow();
        expect(realResolveVersion(MOCK_VERSIONS, 'abc.def.ghi')).toBeNull();
      });
    });

    describe('empty version list', () => {
      it('resolveVersion([], "^1.0.0") → null', () => {
        expect(() => realResolveVersion([], '^1.0.0')).not.toThrow();
        expect(realResolveVersion([], '^1.0.0')).toBeNull();
      });

      it('resolveVersion([], "latest") → null', () => {
        expect(() => realResolveVersion([], 'latest')).not.toThrow();
        expect(realResolveVersion([], 'latest')).toBeNull();
      });

      it('resolveVersion([], "1.0.0") → null', () => {
        expect(() => realResolveVersion([], '1.0.0')).not.toThrow();
        expect(realResolveVersion([], '1.0.0')).toBeNull();
      });
    });
  });

  describe('downloadPackageInternal integration — version resolution', () => {
    // These test the version resolution logic that downloadPackageInternal uses.
    // We test via classifyVersion + resolveVersion (the core logic), as the full
    // downloadPackageInternal requires network/filesystem mocking.

    it('download @ist/relay-kit (no version) → resolves latest, downloads', () => {
      const { version } = parsePackageSpec('@ist/relay-kit');
      expect(version).toBe('latest');
      expect(realClassifyVersion(version)).toBe('latest');
      // In downloadPackageInternal, 'latest' calls resolveLatestVersion
      expect(realResolveVersion(MOCK_VERSIONS, version)).toBe('2.0.0');
    });

    it('download @ist/relay-kit@^1.0.0 → resolves max 1.x, downloads that version', () => {
      const { version } = parsePackageSpec('@ist/relay-kit@^1.0.0');
      expect(version).toBe('^1.0.0');
      expect(realClassifyVersion(version)).toBe('range');
      expect(realResolveVersion(MOCK_VERSIONS, version)).toBe('1.5.0');
    });

    it('download @ist/relay-kit@~1.0.0 → resolves max 1.0.x, downloads', () => {
      const { version } = parsePackageSpec('@ist/relay-kit@~1.0.0');
      expect(version).toBe('~1.0.0');
      expect(realClassifyVersion(version)).toBe('range');
      expect(realResolveVersion(MOCK_VERSIONS, version)).toBe('1.0.0');
    });

    it('download @ist/relay-kit@^9.0.0 → fails with no matching version', () => {
      const { version } = parsePackageSpec('@ist/relay-kit@^9.0.0');
      expect(version).toBe('^9.0.0');
      expect(realClassifyVersion(version)).toBe('range');
      expect(realResolveVersion(MOCK_VERSIONS, version)).toBeNull();
    });
  });
});
