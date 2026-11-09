import { describe, it, expect } from 'vitest';

// WS1: built-in rule sets are now exported (additive). Verify both the direct
// safety.ts exports and the lib.ts barrel re-exports, plus getBuiltinRules().
import {
  DANGEROUS_PATTERNS,
  SAFE_PATTERNS,
  SAFE_PATH_PATTERNS,
  getBuiltinRules,
  isDangerous,
  isSafe,
} from '../safety.js';
import * as lib from '../lib.js';

describe('WS1 built-in rule exports', () => {
  it('exports the three rule arrays as non-empty RegExp[]', () => {
    for (const arr of [DANGEROUS_PATTERNS, SAFE_PATTERNS, SAFE_PATH_PATTERNS]) {
      expect(Array.isArray(arr)).toBe(true);
      expect(arr.length).toBeGreaterThan(0);
      expect(arr.every((p) => p instanceof RegExp)).toBe(true);
    }
  });

  it('getBuiltinRules() returns the .source strings in declaration order', () => {
    const rules = getBuiltinRules();
    expect(rules.dangerous).toEqual(DANGEROUS_PATTERNS.map((p) => p.source));
    expect(rules.safe).toEqual(SAFE_PATTERNS.map((p) => p.source));
    expect(rules.safePath).toEqual(SAFE_PATH_PATTERNS.map((p) => p.source));
    // Every entry is a plain string, not a RegExp.
    for (const list of [rules.dangerous, rules.safe, rules.safePath]) {
      expect(list.every((s) => typeof s === 'string')).toBe(true);
    }
  });

  it('re-exports the same symbols through the lib.ts barrel', () => {
    expect(lib.getBuiltinRules).toBe(getBuiltinRules);
    expect(lib.DANGEROUS_PATTERNS).toBe(DANGEROUS_PATTERNS);
    expect(lib.SAFE_PATTERNS).toBe(SAFE_PATTERNS);
    expect(lib.SAFE_PATH_PATTERNS).toBe(SAFE_PATH_PATTERNS);
    // Legacy exports still present.
    expect(typeof lib.isDangerous).toBe('function');
    expect(typeof lib.isSafe).toBe('function');
  });

  it('existing isDangerous/isSafe behavior is unchanged (regression)', () => {
    expect(isDangerous('sudo rm -rf /')).toBe(true);
    expect(isSafe('npm install')).toBe(true);
    expect(isSafe('sudo rm -rf /')).toBe(false); // dangerous wins
    expect(isSafe('some-unknown-cmd --wat')).toBe(false);
  });
});
