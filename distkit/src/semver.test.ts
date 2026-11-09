/**
 * Semver primitives + forward-only bump (P4).
 *
 * Coverage: parse strictness, exact predicate, spec classification, precedence
 * (incl. prerelease), range satisfier (caret/tilde/comparators/union + fail-loud
 * on unsupported), and every bump action (forward-only guarantee).
 */
import { describe, it, expect } from 'vitest';
import {
  parseSemver,
  isExactVersion,
  classifySpec,
  compareSemver,
  satisfiesRange,
  bumpVersion,
} from './index.js';
import { SemverError } from './index.js';

describe('parseSemver / isExactVersion', () => {
  it('parses a strict exact version', () => {
    const v = parseSemver('1.2.3');
    expect(v).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: [], build: [] });
  });

  it('parses prerelease + build with correct identifier types', () => {
    const v = parseSemver('1.2.3-alpha.1+build.5');
    expect(v?.prerelease).toEqual(['alpha', 1]);
    expect(v?.build).toEqual(['build', '5']);
  });

  it('rejects ranges, tags, leading-v and partials', () => {
    for (const bad of ['^1.2.3', '~1.2', '>=1.0.0', 'latest', 'v1.2.3', '1.2', '1.2.x', '']) {
      expect(parseSemver(bad)).toBeNull();
      expect(isExactVersion(bad)).toBe(false);
    }
  });

  it('rejects leading-zero numeric components', () => {
    expect(parseSemver('01.2.3')).toBeNull();
    expect(parseSemver('1.02.3')).toBeNull();
  });
});

describe('classifySpec', () => {
  it('classifies exact / tag / range', () => {
    expect(classifySpec('1.2.3')).toBe('exact');
    expect(classifySpec('latest')).toBe('tag');
    expect(classifySpec('next')).toBe('tag');
    expect(classifySpec('^1.2.3')).toBe('range');
    expect(classifySpec('>=1.0.0 <2.0.0')).toBe('range');
    expect(classifySpec('1.x')).toBe('range');
  });
});

describe('compareSemver', () => {
  it('orders by core then prerelease precedence', () => {
    expect(compareSemver('1.0.0', '2.0.0')).toBe(-1);
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    // prerelease < release
    expect(compareSemver('1.0.0-alpha', '1.0.0')).toBe(-1);
    // numeric < alphanumeric identifiers
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    // longer prerelease wins when prefix equal
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
  });

  it('throws on a non-exact operand', () => {
    expect(() => compareSemver('^1.0.0', '1.0.0')).toThrow(SemverError);
  });
});

describe('satisfiesRange', () => {
  it('handles exact / * / comparators', () => {
    expect(satisfiesRange('1.2.3', '1.2.3')).toBe(true);
    expect(satisfiesRange('1.2.3', '*')).toBe(true);
    expect(satisfiesRange('1.2.3', '>=1.0.0')).toBe(true);
    expect(satisfiesRange('0.9.0', '>=1.0.0')).toBe(false);
    expect(satisfiesRange('1.5.0', '>=1.0.0 <2.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '>=1.0.0 <2.0.0')).toBe(false);
  });

  it('handles caret and tilde', () => {
    expect(satisfiesRange('1.9.9', '^1.2.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.2.0')).toBe(false);
    expect(satisfiesRange('0.2.9', '^0.2.0')).toBe(true);
    expect(satisfiesRange('0.3.0', '^0.2.0')).toBe(false);
    expect(satisfiesRange('1.2.9', '~1.2.0')).toBe(true);
    expect(satisfiesRange('1.3.0', '~1.2.0')).toBe(false);
  });

  it('handles || unions', () => {
    expect(satisfiesRange('3.0.0', '^1.0.0 || ^3.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.0.0 || ^3.0.0')).toBe(false);
  });

  it('THROWS (fail-loud) on unsupported syntax rather than silently passing', () => {
    expect(() => satisfiesRange('1.2.3', '1.2.x')).toThrow(SemverError);
    expect(() => satisfiesRange('1.2.3', '1.0.0 - 2.0.0')).toThrow(SemverError);
  });
});

describe('bumpVersion (forward-only)', () => {
  it('bumps patch/minor/major', () => {
    expect(bumpVersion('1.2.3', { type: 'patch' })).toBe('1.2.4');
    expect(bumpVersion('1.2.3', { type: 'minor' })).toBe('1.3.0');
    expect(bumpVersion('1.2.3', { type: 'major' })).toBe('2.0.0');
  });

  it('bumps prerelease from a release (advances patch)', () => {
    expect(bumpVersion('1.2.3', { type: 'prerelease' })).toBe('1.2.4-0');
    expect(bumpVersion('1.2.3', { type: 'prerelease', preid: 'beta' })).toBe('1.2.4-beta.0');
  });

  it('increments an existing prerelease sequence', () => {
    expect(bumpVersion('1.2.4-0', { type: 'prerelease' })).toBe('1.2.4-1');
    expect(bumpVersion('1.2.4-beta.0', { type: 'prerelease' })).toBe('1.2.4-beta.1');
    expect(bumpVersion('1.2.4-beta.1', { type: 'prerelease', preid: 'beta' })).toBe('1.2.4-beta.2');
  });

  it('restarts the prerelease when preid changes', () => {
    expect(bumpVersion('1.2.4-alpha.3', { type: 'prerelease', preid: 'beta' })).toBe('1.2.4-beta.0');
  });

  it('accepts an explicit forward version', () => {
    expect(bumpVersion('1.2.3', { type: 'explicit', version: '1.5.0' })).toBe('1.5.0');
  });

  it('rejects a non-advancing or invalid explicit version (forward-only)', () => {
    expect(() => bumpVersion('1.2.3', { type: 'explicit', version: '1.2.3' })).toThrow(SemverError);
    expect(() => bumpVersion('1.2.3', { type: 'explicit', version: '1.0.0' })).toThrow(SemverError);
    expect(() => bumpVersion('1.2.3', { type: 'explicit', version: 'latest' })).toThrow(SemverError);
  });

  it('rejects a non-exact current version', () => {
    expect(() => bumpVersion('^1.2.3', { type: 'patch' })).toThrow(SemverError);
  });
});
