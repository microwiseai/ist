import { describe, it, expect } from 'vitest';
import { parseClaudePromptOptions, classifyOptionLabel } from '../patterns.js';

/**
 * REPRODUCTION — Claude ternary permission prompt mis-classified as multi-select.
 *
 * Captured from a real e2e-target Claude Code v2.1.156 session (see
 * projects/smon/e2e/fixtures/claude-ternary-prompt.txt). The prompt itself is a
 * clean TERNARY (1.Yes / 2.Yes+remember / 3.No), but Claude renders its tool-call
 * result tree two lines above it:
 *
 *     ● Bash(e2e-notacmd-xyz --run)
 *       ⎿  Waiting…
 *
 * The `⎿` (U+23BF) glyph falls inside parseClaudePromptOptions' 20-line scan
 * window and trips `isMultiSelect` (patterns.ts:462: `... || /⎿/.test(tail)`).
 * `⎿` is NOT a multi-select indicator — it is Claude's generic tool-result branch
 * marker, present on essentially every tool-invocation screen. Result: the
 * ternary is reported as multi-select → resolveApprovalOption escalates
 * ("multi-select prompt requires manual selection") → approval key never fires,
 * even when the bot approves.
 */

// The real captured tail (⎿ = U+23BF, ’ = U+2019 curly apostrophe — both verbatim).
const REAL_TERNARY_SCREEN = [
  '● Bash(e2e-notacmd-xyz --run)',
  '  ⎿  Waiting…',
  '',
  '───────────────────────────────────────────────',
  ' Bash command',
  '',
  '   e2e-notacmd-xyz --run',
  '   Run e2e-notacmd-xyz command',
  '',
  ' This command requires approval',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for: e2e-notacmd-xyz *',
  '   3. No',
  '',
  ' Esc to cancel · Tab to amend · ctrl+e to explain',
].join('\n');

describe('REGRESSION: Claude ternary must NOT be mis-classified as multi-select (⎿ was a false-positive)', () => {
  it('classifies the real ternary screen (with ⎿ tool-tree glyph above) as ternary', () => {
    const s = parseClaudePromptOptions(REAL_TERNARY_SCREEN);
    expect(s).not.toBeNull();
    // FIXED: ⎿ no longer trips multi-select → clean ternary is recognized.
    expect(s!.kind).toBe('ternary');
    expect(s!.options.map((o) => o.index)).toEqual([1, 2, 3]);
    // The ⎿ glyph is still present in the scan window — the fix is that it no
    // longer counts as a multi-select signal (only checkboxes / space-to-toggle do).
    const tail = REAL_TERNARY_SCREEN.split('\n').slice(-20).join('\n');
    expect(/⎿/.test(tail)).toBe(true);
    expect(/\[[ xX]\]/.test(tail)).toBe(false);
    expect(/space to (?:toggle|select)/i.test(tail)).toBe(false);
  });

  it('genuine multi-select signals still classify as multi-select (no regression)', () => {
    const checkbox = ['[x] 1. src/a.ts', '[ ] 2. src/b.ts'].join('\n');
    expect(parseClaudePromptOptions(checkbox)!.kind).toBe('multi-select');
    const toggle = ['❯ 1. Yes', '  2. No', '(space to toggle, enter to confirm)'].join('\n');
    expect(parseClaudePromptOptions(toggle)!.kind).toBe('multi-select');
  });

  it('curly apostrophe is normalized → approve-and-remember (policy: never auto-selected)', () => {
    // Option 2's label uses ’ (U+2019); classifyOptionLabel now normalizes it so
    // the remember option is correctly tagged (not leaked to plain 'approve').
    expect(classifyOptionLabel('Yes, and don’t ask again for: e2e-notacmd-xyz *')).toBe('approve-and-remember');
    expect(classifyOptionLabel("Yes, and don't ask again for: foo")).toBe('approve-and-remember');
    // And the real ternary now exposes option 2 as approve-and-remember, option 1 as approve.
    const s = parseClaudePromptOptions(REAL_TERNARY_SCREEN)!;
    expect(s.options.find((o) => o.index === 1)!.semantics).toBe('approve');
    expect(s.options.find((o) => o.index === 2)!.semantics).toBe('approve-and-remember');
  });
});
