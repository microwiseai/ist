import { describe, it, expect } from 'vitest';
import { addToolsToProfile, removeToolsFromProfile } from './profile-permissions.js';

const PROFILE = `---
name: tda-manager
extends: _base
allowedTools:
  - Bash(imessenger:*)
  - Bash(ilogsession:*)
  - Bash(isesh:*)
---

# Manager Role

Body stays untouched.
`;

describe('addToolsToProfile', () => {
  it('unions a new tool into allowedTools', () => {
    const { content, added } = addToolsToProfile(PROFILE, ['Bash(smon:*)']);
    expect(added).toEqual(['Bash(smon:*)']);
    expect(content).toContain('  - Bash(isesh:*)\n  - Bash(smon:*)');
    // body preserved
    expect(content).toContain('# Manager Role');
  });

  it('is idempotent — already-present tools are not duplicated', () => {
    const { content, added } = addToolsToProfile(PROFILE, ['Bash(isesh:*)']);
    expect(added).toEqual([]);
    expect(content).toBe(PROFILE);
    expect(content.match(/Bash\(isesh:\*\)/g)).toHaveLength(1);
  });

  it('adds only the missing subset', () => {
    const { added } = addToolsToProfile(PROFILE, ['Bash(isesh:*)', 'Bash(smon:*)']);
    expect(added).toEqual(['Bash(smon:*)']);
  });

  it('preserves list indentation', () => {
    const { content } = addToolsToProfile(PROFILE, ['Bash(speek:*)']);
    expect(content).toContain('  - Bash(speek:*)');
  });

  it('no-ops on a file without front-matter', () => {
    const plain = '# no front-matter\nhello';
    const { content, added } = addToolsToProfile(plain, ['Bash(smon:*)']);
    expect(added).toEqual([]);
    expect(content).toBe(plain);
  });

  it('creates an allowedTools block when the key is absent', () => {
    const noKey = `---\nname: x\n---\nbody\n`;
    const { content, added } = addToolsToProfile(noKey, ['Bash(smon:*)']);
    expect(added).toEqual(['Bash(smon:*)']);
    expect(content).toContain('allowedTools:');
    expect(content).toContain('  - Bash(smon:*)');
  });
});

describe('removeToolsFromProfile', () => {
  it('removes exactly the named tools', () => {
    const granted = addToolsToProfile(PROFILE, ['Bash(smon:*)', 'Bash(speek:*)']).content;
    const { content, removed } = removeToolsFromProfile(granted, ['Bash(smon:*)', 'Bash(speek:*)']);
    expect(removed.sort()).toEqual(['Bash(smon:*)', 'Bash(speek:*)']);
    expect(content).toBe(PROFILE); // round-trips back to original
  });

  it('leaves base permissions intact', () => {
    const { content, removed } = removeToolsFromProfile(PROFILE, ['Bash(smon:*)']);
    expect(removed).toEqual([]);
    expect(content).toContain('Bash(isesh:*)');
    expect(content).toBe(PROFILE);
  });
});
