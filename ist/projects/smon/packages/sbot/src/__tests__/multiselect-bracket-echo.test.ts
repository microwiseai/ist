import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseClaudePromptOptions } from '../patterns.js';

/**
 * REGRESSION — `[ ]` / `[x]` inside the echoed command body (│ box) made a plain
 * "1. Yes / 2. No" prompt classify as multi-select → smon escalated with
 * "multi-select prompt requires manual selection".
 * Real screen: ~/.ist/smon/escalations/smon-mgr-a-xref-20261009-080219-957.txt
 */
const realScreen = readFileSync(
  join(__dirname, 'fixtures', 'xref-binary-bracket-echo.screen.txt'),
  'utf8',
);

describe('multi-select detection ignores brackets in command echo', () => {
  it('real xref screen (grep regex with [ ]) is binary, not multi-select', () => {
    expect(realScreen).toContain("'^[ ]*[a-z0-9:_-]+'");
    const r = parseClaudePromptOptions(realScreen)!;
    expect(r.kind).toBe('binary');
    expect(r.options.map((o) => o.semantics)).toEqual(['approve', 'deny']);
    expect(r.options[0].cursor).toBe(true);
  });

  it('markdown checklist ([x] / [ ]) echoed in the command box is safe', () => {
    const screen = [
      ' Bash command',
      ' │ cat > TODO.md <<EOF',
      ' │ - [x] done item',
      ' │ - [ ] pending item',
      ' │ [X] bare checkbox line',
      ' │ (space to toggle) literal text',
      ' │ EOF',
      '',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      "   2. Yes, and don't ask again for cat commands",
      '   3. No',
      '',
      ' Esc to cancel · Tab to amend',
    ].join('\n');
    expect(parseClaudePromptOptions(screen)!.kind).toBe('ternary');
  });

  it('markdown checklist without box prefix is still not multi-select', () => {
    const screen = ['- [x] done', '- [ ] todo', 'Do you want to proceed?', '❯ 1. Yes', '  2. No'].join('\n');
    expect(parseClaudePromptOptions(screen)!.kind).toBe('binary');
  });

  it('genuine multi-select: checkbox after the number (AskUserQuestion style)', () => {
    const screen = [
      ' Which files should be included?',
      ' ❯ 1. [ ] src/a.ts',
      '   2. [x] src/b.ts',
      '   3. [ ] src/c.ts',
      '   4. Submit',
      '',
      ' Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    const r = parseClaudePromptOptions(screen)!;
    expect(r.kind).toBe('multi-select');
    expect(r.options[0].label).toBe('src/a.ts');
  });

  it('genuine multi-select: checkbox before the number / space-to-toggle hint', () => {
    expect(parseClaudePromptOptions('[x] 1. src/a.ts\n[ ] 2. src/b.ts')!.kind).toBe('multi-select');
    expect(
      parseClaudePromptOptions(' ❯ 1. Yes\n   2. No\n (space to toggle, enter to confirm)')!.kind,
    ).toBe('multi-select');
  });
});
