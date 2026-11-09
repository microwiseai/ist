import { describe, it, expect, afterEach } from 'vitest';
import {
  registerPatternProvider,
  setPatternProvider,
  getPatternProviderFor,
  clearPatternProviders,
  hasPermissionPrompt,
  detectPermissionRequest,
  isWaitingForInput,
} from '../patterns.js';

/**
 * Minimal fake provider that reports a permission prompt only when the screen
 * contains a cliType-specific marker. Lets us prove that detection dispatches
 * to the provider matching the session's cliType.
 */
function makeProvider(cliType: string, marker: string) {
  return {
    cliType,
    hasPermissionPrompt: (out: string) => out.includes(marker),
    hasQuestionPrompt: () => false,
    // Legacy IStatusPatternProvider surface (unused by these tests) — cast away.
  } as any;
}

describe('per-cliType provider dispatch (de-Claude wiring)', () => {
  afterEach(() => {
    clearPatternProviders();
    setPatternProvider(undefined as any);
  });

  it('routes to the provider registered for the given cliType', () => {
    registerPatternProvider('codex', makeProvider('codex', 'CODEX_PROMPT'));
    registerPatternProvider('claude', makeProvider('claude', 'CLAUDE_PROMPT'));

    // Codex screen only matches under the codex cliType
    expect(hasPermissionPrompt('...CODEX_PROMPT...', 'codex')).toBe(true);
    expect(hasPermissionPrompt('...CODEX_PROMPT...', 'claude')).toBe(false);

    // Claude screen only matches under the claude cliType
    expect(hasPermissionPrompt('...CLAUDE_PROMPT...', 'claude')).toBe(true);
    expect(hasPermissionPrompt('...CLAUDE_PROMPT...', 'codex')).toBe(false);
  });

  it('getPatternProviderFor prefers registry, then default', () => {
    const def = makeProvider('default', 'X');
    const codex = makeProvider('codex', 'Y');
    setPatternProvider(def);
    registerPatternProvider('codex', codex);

    expect(getPatternProviderFor('codex')).toBe(codex);
    // Unknown cliType → falls back to the default provider (S3 isolation)
    expect(getPatternProviderFor('gemini')).toBe(def);
    expect(getPatternProviderFor(undefined)).toBe(def);
  });

  it('unknown cliType with no default provider uses built-in fallback patterns', () => {
    // No providers registered, no default set → Claude-oriented fallback.
    expect(hasPermissionPrompt('❯ 1. Yes', 'gemini')).toBe(true);
    expect(hasPermissionPrompt('nothing here', 'gemini')).toBe(false);
  });

  it('detectPermissionRequest threads cliType into hasPermissionPrompt', () => {
    // codex provider says "prompt present" but Claude extraction patterns will
    // not match a codex screen → returns an "unknown" request (detected, but
    // not auto-approvable). This is the milestone-1 boundary: codex prompts are
    // DETECTED (→ escalation), structured extraction/approval-keys is M2.
    registerPatternProvider('codex', makeProvider('codex', 'CODEX_PROMPT'));
    const req = detectPermissionRequest('some CODEX_PROMPT screen', 'codex');
    expect(req).not.toBeNull();
    expect(req!.type).toBe('unknown');

    // Without the codex cliType, the same screen is not detected at all.
    expect(detectPermissionRequest('some CODEX_PROMPT screen', 'claude')).toBeNull();
  });

  it('isWaitingForInput is cliType-aware', () => {
    registerPatternProvider('codex', makeProvider('codex', 'CODEX_PROMPT'));
    expect(isWaitingForInput('CODEX_PROMPT', 'codex')).toBe(true);
    expect(isWaitingForInput('CODEX_PROMPT', 'claude')).toBe(false);
  });
});
