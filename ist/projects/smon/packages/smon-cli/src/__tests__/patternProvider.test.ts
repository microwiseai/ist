import { describe, it, expect, afterEach } from 'vitest'
import {
  registerPatternProvider,
  getPatternProviderFor,
  clearPatternProviders,
  setPatternProvider,
  detectPermissionRequest,
} from '@ist/sbot'
import {
  createPatternProvider,
  extractCanonicalRequest,
  getApprovalKeys,
  resolveApprovalKey,
  isNamedKey,
  classifyStall,
  evaluateStallSignals,
} from '../cli/patternProvider.js'

// A real Codex "run command?" permission screen. Note it uses '›' (not Claude's
// '❯') and "Would you like to run" (not "Do you want to"), so sbot's built-in
// Claude fallback does NOT recognize it — that's the whole point of wiring the
// codex adapter provider.
const CODEX_EXEC_UI = [
  'Would you like to run the following command?',
  '',
  '  $ npm run build',
  '',
  '› 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for commands that start with `npm` (p)",
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel',
].join('\n')

describe('createPatternProvider (F-1 adapter bridge)', () => {
  afterEach(() => {
    clearPatternProviders()
    setPatternProvider(undefined as any)
  })

  it('builds a codex provider from the published adapter and exposes the legacy bridge', async () => {
    const provider = await createPatternProvider('codex')
    expect(provider).not.toBeNull()
    // F-1 bridge: detectActivityDetail is exposed on the legacy-compat provider
    expect(typeof (provider as any).detectActivityDetail).toBe('function')
    // The codex provider recognizes a real codex permission screen
    expect(provider!.hasPermissionPrompt(CODEX_EXEC_UI)).toBe(true)
  })

  it('returns null for a cliType with no installed adapter (→ fallback path, S3)', async () => {
    const provider = await createPatternProvider('no-such-cli')
    expect(provider).toBeNull()
  })

  it('dispatches codex detection only under the codex cliType', async () => {
    const provider = await createPatternProvider('codex')
    registerPatternProvider('codex', provider!)

    // With codex provider → the prompt is DETECTED (non-null). Claude-specific
    // structured extraction won't match, so type is 'unknown' (M1 boundary:
    // detected → escalation; structured target/approval-keys is M2).
    expect(detectPermissionRequest(CODEX_EXEC_UI, 'codex')).not.toBeNull()
    expect(getPatternProviderFor('codex')).toBe(provider)

    // Under 'claude' (no provider registered, no default) → built-in Claude
    // fallback, which does NOT recognize the codex '›' menu → NOT detected.
    expect(detectPermissionRequest(CODEX_EXEC_UI, 'claude')).toBeNull()
  })
})

describe('extractCanonicalRequest (M2a-1 canonical target)', () => {
  it('extracts the CLI-neutral { kind, target } from a codex exec prompt', async () => {
    // Adapter must be created first (populates the cliType→adapter map)
    await createPatternProvider('codex')
    const canonical = extractCanonicalRequest('codex', CODEX_EXEC_UI)
    expect(canonical).toEqual({ kind: 'exec', target: 'npm run build' })
  })

  it('returns null for an unknown cliType / non-prompt content', async () => {
    await createPatternProvider('codex')
    expect(extractCanonicalRequest('no-such-cli', CODEX_EXEC_UI)).toBeNull()
    expect(extractCanonicalRequest('codex', 'just some idle output')).toBeNull()
  })
})

describe('getApprovalKeys (M2a-3)', () => {
  it('returns the codex approval-key map (y / p / Escape, sendEnter=false)', async () => {
    await createPatternProvider('codex')
    const keys = getApprovalKeys('codex', CODEX_EXEC_UI)
    expect(keys?.yes).toEqual({ keys: 'y', sendEnter: false })
    // exec (not apply_patch) → yesRemember uses 'p'
    expect(keys?.yesRemember).toEqual({ keys: 'p', sendEnter: false })
    expect(keys?.no).toEqual({ keys: 'Escape', sendEnter: false })
  })
})

describe('resolveApprovalKey (M2a-3 fire key, canFire-gated)', () => {
  it('resolves the codex yes key as literal y / no Enter / not named', async () => {
    await createPatternProvider('codex')
    expect(resolveApprovalKey('codex', CODEX_EXEC_UI)).toEqual({
      keys: 'y',
      sendEnter: false,
      named: false,
    })
  })

  it('returns null when canFire is false (partial/non-actionable screen)', async () => {
    await createPatternProvider('codex')
    // "Would you like to run" without the rendered confirm footer → canFire=false
    expect(resolveApprovalKey('codex', 'Would you like to run the following command?')).toBeNull()
    expect(resolveApprovalKey('no-such-cli', CODEX_EXEC_UI)).toBeNull()
  })
})

// A real GitHub Copilot CLI (@github/copilot v1.0.76) approval box. Uses the
// measured 3-option select ("Allow once" / "Always allow" / "Deny") plus the
// "Execute shell command" title — neither Claude's nor codex's fallback parses
// it, so the copilot adapter provider is what recognizes/extracts it.
const COPILOT_EXEC_UI = [
  'Execute shell command',
  'echo hi > approve_test.txt',
  '> Allow once',
  '  Always allow',
  '  Deny',
  'Enter to select · Esc to cancel',
].join('\n')

describe('copilot adapter bridge (additive — mirrors codex)', () => {
  afterEach(() => {
    clearPatternProviders()
    setPatternProvider(undefined as any)
  })

  it('builds a copilot provider from the published adapter and recognizes its approval box', async () => {
    const provider = await createPatternProvider('copilot')
    expect(provider).not.toBeNull()
    expect(typeof (provider as any).detectActivityDetail).toBe('function')
    expect(provider!.hasPermissionPrompt(COPILOT_EXEC_UI)).toBe(true)
  })

  it('extractCanonicalRequest → { kind:execute, target } from the copilot exec box', async () => {
    await createPatternProvider('copilot')
    expect(extractCanonicalRequest('copilot', COPILOT_EXEC_UI)).toEqual({
      kind: 'execute',
      target: 'echo hi > approve_test.txt',
    })
  })

  it('getApprovalKeys → measured 3-option select map (Enter / Down+Enter / Escape)', async () => {
    await createPatternProvider('copilot')
    const keys = getApprovalKeys('copilot', COPILOT_EXEC_UI)
    expect(keys?.yes).toEqual({ keys: 'Enter', sendEnter: false })
    expect(keys?.yesRemember).toEqual({ keys: 'Down', sendEnter: true })
    expect(keys?.no).toEqual({ keys: 'Escape', sendEnter: false })
  })

  it('resolveApprovalKey → yes is the named Enter key (canFire-gated)', async () => {
    await createPatternProvider('copilot')
    expect(resolveApprovalKey('copilot', COPILOT_EXEC_UI)).toEqual({
      keys: 'Enter',
      sendEnter: false,
      named: true,
    })
    // No rendered "Allow once" box → canFire=false → null (mis-fire guard).
    expect(resolveApprovalKey('copilot', 'Execute shell command')).toBeNull()
  })
})

// A real Google Antigravity (agy, Gemini-family) permission screen. Uses
// "Requesting permission for:" + "Run this command?" + "1. Yes, run command"
// and "esc to cancel" — none of which Claude's or codex's fallback parses, so
// the agy adapter provider is what recognizes it.
const AGY_RUN_UI = [
  'Requesting permission for:',
  '',
  '  Run this command?',
  '  $ npm run build',
  '',
  '  1. Yes, run command',
  '  2. No, and tell agy what to do differently',
  '',
  'esc to cancel',
].join('\n')

// agy's directory-trust prompt (shown on entering a new/untrusted project).
const AGY_TRUST_UI = [
  'Do you trust the contents of this project?',
  '',
  '  1. Yes',
  '  2. No',
  'esc to cancel',
].join('\n')

describe('agy adapter bridge (additive — mirrors codex/copilot; detection-only M1)', () => {
  afterEach(() => {
    clearPatternProviders()
    setPatternProvider(undefined as any)
  })

  it('builds an agy provider from the published adapter and recognizes its permission box', async () => {
    const provider = await createPatternProvider('agy')
    expect(provider).not.toBeNull()
    // F-1 bridge: detectActivityDetail is exposed on the legacy-compat provider
    expect(typeof (provider as any).detectActivityDetail).toBe('function')
    expect(provider!.hasPermissionPrompt(AGY_RUN_UI)).toBe(true)
    // Also recognizes the directory-trust prompt.
    expect(provider!.hasPermissionPrompt(AGY_TRUST_UI)).toBe(true)
  })

  it('dispatches agy detection only under the agy cliType', async () => {
    const provider = await createPatternProvider('agy')
    registerPatternProvider('agy', provider!)

    // With the agy provider → the prompt is DETECTED (non-null).
    expect(detectPermissionRequest(AGY_RUN_UI, 'agy')).not.toBeNull()
    expect(getPatternProviderFor('agy')).toBe(provider)

    // Under 'claude' (no provider registered, no default) → built-in Claude
    // fallback, which does NOT recognize the agy menu → NOT detected.
    expect(detectPermissionRequest(AGY_RUN_UI, 'claude')).toBeNull()
  })

  it('gracefully degrades the M2a surface (no extractor / no adapter keys yet)', async () => {
    await createPatternProvider('agy')
    // adapters-agy@0.1.0 is detection-only: no canonical extractor and no
    // adapter approval-key map. Both paths must return null (→ caller keeps the
    // legacy Claude approval path / escalates), never throw.
    expect(extractCanonicalRequest('agy', AGY_RUN_UI)).toBeNull()
    expect(getApprovalKeys('agy', AGY_RUN_UI)).toBeNull()
    expect(resolveApprovalKey('agy', AGY_RUN_UI)).toBeNull()
  })

  it('classifyStall: agy permission screen is promptLike (adapter recognizes it → backstop defers)', async () => {
    const provider = await createPatternProvider('agy')
    const v = classifyStall(provider!, AGY_RUN_UI)
    expect(v.promptLike).toBe(true)
  })
})

describe('isNamedKey', () => {
  it('treats literal chars as text and tmux key names as named', () => {
    expect(isNamedKey('y')).toBe(false)
    expect(isNamedKey('p')).toBe(false)
    expect(isNamedKey('Escape')).toBe(true)
    expect(isNamedKey('Enter')).toBe(true)
    expect(isNamedKey('C-c')).toBe(true)
    expect(isNamedKey('F2')).toBe(true)
  })
})

describe('stall evaluator (Layer 2 adapter re-check)', () => {
  it('classifyStall: codex permission screen is promptLike (adapter recognizes it → backstop defers)', async () => {
    const provider = await createPatternProvider('codex')
    const v = classifyStall(provider!, CODEX_EXEC_UI)
    expect(v.promptLike).toBe(true) // known prompt → NOT an unknown stall
    expect(v).toHaveProperty('active')
    expect(v).toHaveProperty('cleanIdle')
  })

  it('evaluateStallSignals returns null when the session has no adapter-backed provider (defer/off)', () => {
    // Unknown/unresolvable session → no provider → null → backstop stays off.
    expect(evaluateStallSignals('no-such-session-xyz', CODEX_EXEC_UI)).toBeNull()
  })
})
