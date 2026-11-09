/** QA 2026-10-02 LOW: a parser error is "undeterminable", never null (= safe). */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../shellWords.js', async (orig) => ({
  ...(await orig<typeof import('../shellWords.js')>()),
  parseShell: () => { throw new Error('boom'); },
}));

import { findDangerousCommand, isUndeterminable } from '../bashDanger.js';
import { evaluateSafety } from '../safety.js';

describe('QA LOW: parser error → undeterminable', () => {
  it('findDangerousCommand returns an undeterminable label, evaluateSafety escalates', () => {
    const label = findDangerousCommand('ls');
    expect(isUndeterminable(label)).toBe(true);
    expect(label).toMatch(/parser error \(boom\)/);
    const r = evaluateSafety({ type: 'bash', action: 'execute', target: 'ls', fullMatch: 'ls' } as never);
    expect(r.decision).toBe('escalate');
  });
});
