import { describe, it, expect } from 'vitest';
import { parseClaudePromptOptions, classifyOptionLabel } from '../patterns.js';

describe('classifyOptionLabel', () => {
  it('classifies plain approve', () => {
    expect(classifyOptionLabel('Yes')).toBe('approve');
    expect(classifyOptionLabel('Yes, proceed')).toBe('approve');
  });
  it('classifies approve-and-remember (never a plain approve)', () => {
    expect(classifyOptionLabel("Yes, and don't ask again for git push commands in this project")).toBe('approve-and-remember');
    expect(classifyOptionLabel('Yes, and allow access to .git and similar commands')).toBe('approve-and-remember');
    expect(classifyOptionLabel('Yes, allow all edits during this session')).toBe('approve-and-remember');
  });
  it('classifies deny', () => {
    expect(classifyOptionLabel('No')).toBe('deny');
    expect(classifyOptionLabel('No, and tell Claude what to do differently (esc)')).toBe('deny');
  });
});

describe('parseClaudePromptOptions', () => {
  it('parses a binary Yes/No prompt', () => {
    const s = 'Do you want to proceed?\n❯ 1. Yes\n  2. No';
    const r = parseClaudePromptOptions(s)!;
    expect(r.kind).toBe('binary');
    expect(r.options.map((o) => o.index)).toEqual([1, 2]);
    expect(r.options[0].semantics).toBe('approve');
    expect(r.options[0].cursor).toBe(true);
    expect(r.options[1].semantics).toBe('deny');
  });

  it('parses a ternary prompt with a remember option', () => {
    const s = [
      '● Bash(git push)',
      'Do you want to proceed?',
      '❯ 1. Yes',
      "  2. Yes, and don't ask again for git push commands in this project",
      '  3. No, and tell Claude what to do differently (esc)',
    ].join('\n');
    const r = parseClaudePromptOptions(s)!;
    expect(r.kind).toBe('ternary');
    expect(r.options.map((o) => o.semantics)).toEqual(['approve', 'approve-and-remember', 'deny']);
  });

  it('flags multi-select prompts (checkbox / space-to-toggle)', () => {
    const cb = ['❯ 1. Yes', '  2. No', '(space to toggle, enter to confirm)'].join('\n');
    expect(parseClaudePromptOptions(cb)!.kind).toBe('multi-select');
    const box = ['[x] 1. src/a.ts', '[ ] 2. src/b.ts'].join('\n');
    expect(parseClaudePromptOptions(box)!.kind).toBe('multi-select');
  });

  it('classifies single-select-N (>3 options)', () => {
    const s = '❯ 1. Yes\n  2. Maybe\n  3. Later\n  4. No';
    expect(parseClaudePromptOptions(s)!.kind).toBe('single-select-N');
  });

  it('returns null when there is no numbered menu', () => {
    expect(parseClaudePromptOptions('just some working output, no menu')).toBeNull();
  });

  it('de-dupes repeated/echoed option indices', () => {
    const s = '❯ 1. Yes\n❯ 1. Yes\n  2. No';
    expect(parseClaudePromptOptions(s)!.options.length).toBe(2);
  });
});
