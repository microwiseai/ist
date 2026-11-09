import { describe, it, expect } from 'vitest';
import { buildGroupRegistryUrl } from './group-registry-url.js';

describe('buildGroupRegistryUrl (group=registry)', () => {
  it('builds the group-level npm registry url (default ecosystem)', () => {
    expect(buildGroupRegistryUrl('gitlab.com', 110834981)).toBe(
      'https://gitlab.com/api/v4/groups/110834981/-/packages/npm/',
    );
  });

  it('accepts a full origin and a trailing slash on host', () => {
    expect(buildGroupRegistryUrl('https://gitlab.com/', 42)).toBe(
      'https://gitlab.com/api/v4/groups/42/-/packages/npm/',
    );
  });

  it('honors a self-hosted host (no bundled gitlab.com)', () => {
    expect(buildGroupRegistryUrl('gitlab.example.dev', 7)).toBe(
      'https://gitlab.example.dev/api/v4/groups/7/-/packages/npm/',
    );
  });

  it('supports the pypi ecosystem path segment', () => {
    expect(buildGroupRegistryUrl('gitlab.com', 55, 'pypi')).toBe(
      'https://gitlab.com/api/v4/groups/55/-/packages/pypi/',
    );
  });

  it('throws on an empty host (host is required — no bundled default)', () => {
    expect(() => buildGroupRegistryUrl('', 1)).toThrow(/host is required/);
  });

  it('throws on a non-positive / non-integer gitlabGroupId', () => {
    expect(() => buildGroupRegistryUrl('gitlab.com', 0)).toThrow(/positive integer/);
    expect(() => buildGroupRegistryUrl('gitlab.com', -5)).toThrow(/positive integer/);
    expect(() => buildGroupRegistryUrl('gitlab.com', 1.5)).toThrow(/positive integer/);
  });
});
