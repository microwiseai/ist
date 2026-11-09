import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as tmux from '../src/tmux.js'
import { sendWithRetry, sendText, sendEnterWithVerify } from '../src/send-retry.js'
import { verifyDelivery, hasMessagePattern } from '../src/verify.js'
import { waitForIdle, waitForPattern } from '../src/wait.js'

// Mock tmux module
vi.mock('../src/tmux.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/tmux.js')>()
  const hasSession = vi.fn()
  return {
  hasSession,
  // checkSession over the mocked hasSession (timeout classification is covered in tmux.errors.test.ts)
  checkSession: async (s: string) => (await hasSession(s)) ? 'exists' : 'missing',
  sessionCheckError: real.sessionCheckError,
  capturePane: vi.fn(),
  pasteText: vi.fn(),
  pasteTextBracketed: vi.fn().mockResolvedValue(undefined),
  paneInfo: vi.fn().mockResolvedValue({ sessionCreatedMs: null, paneCommand: null }),
  sendEnter: vi.fn(),
  sendEscape: vi.fn(),
  sleep: vi.fn().mockResolvedValue(undefined)
  }
})

describe('sendWithRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should fail if session does not exist', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(false)

    const result = await sendWithRetry('nonexistent', 'hello')

    expect(result.success).toBe(false)
    expect(result.error).toContain('does not exist')
    expect(result.attempts).toBe(0)
  })

  it('should succeed without verification when skipVerify=true (explicit)', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane)
      .mockResolvedValueOnce('initial content')  // before
      .mockResolvedValueOnce('> hello world\ninitial content')  // mid
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendWithRetry('test-session', 'hello world', { skipVerify: true })

    expect(result.success).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.verified).toBe(false)
    expect(tmux.pasteTextBracketed).toHaveBeenCalledWith('test-session', 'hello world')
    expect(result.method).toBe('none')
    expect(result.delivered).toBeNull()
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })

  it('should verify when skipVerify=false and pane changes', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane)
      .mockResolvedValueOnce('initial')     // before
      .mockResolvedValueOnce('> hello\ninitial')  // mid (after paste)
      .mockResolvedValueOnce('processing hello')  // after (changed from mid)
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendWithRetry('test-session', 'hello', {
      skipVerify: false,
      verifyDelay: 0,
      retryDelay: 0
    })

    expect(result.success).toBe(true)
    expect(result.verified).toBe(true)
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)  // Enter sent exactly once
  })

  it('should soft-fail when verify cannot confirm (no Enter retry)', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    // mid and all after captures return same content (no change detected)
    vi.mocked(tmux.capturePane).mockResolvedValue('no match at all')
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendWithRetry('test-session', 'test', {
      skipVerify: false,
      maxRetries: 3,
      retryDelay: 0,
      verifyDelay: 0
    })

    // Soft-fail: success=true but verified=false
    expect(result.success).toBe(true)
    expect(result.verified).toBe(false)
    // Enter sent exactly once — never retried
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
    expect(tmux.pasteTextBracketed).toHaveBeenCalledTimes(1)
    // unobservable pane → legacy, never claims delivery
    expect(result.method).toBe('legacy')
    expect(result.delivered).toBeNull()
  })

  it('should retry captures (not Enter) when verify is enabled', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane)
      .mockResolvedValueOnce('initial')           // before
      .mockResolvedValueOnce('pasted content')    // mid (after paste)
      .mockResolvedValueOnce('pasted content')    // verify attempt 1 (same as mid — fail)
      .mockResolvedValueOnce('pasted content')    // verify attempt 2 (same — fail)
      .mockResolvedValueOnce('response received') // verify attempt 3 (changed — pass)
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendWithRetry('test-session', 'unique-xyz-msg', {
      skipVerify: false,
      maxRetries: 3,
      retryDelay: 0,
      verifyDelay: 0
    })

    expect(result.success).toBe(true)
    expect(result.verified).toBe(true)
    expect(result.attempts).toBe(3)
    // Enter sent exactly once
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })

  it('should skip verification when skipVerify is true (explicit)', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane)
      .mockResolvedValueOnce('initial')  // before
      .mockResolvedValueOnce('> test')   // mid
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendWithRetry('test-session', 'test', {
      skipVerify: true
    })

    expect(result.success).toBe(true)
    expect(result.verified).toBe(false)
    // before + mid = 2 captures, no after capture
    expect(tmux.capturePane).toHaveBeenCalledTimes(2)
  })
})

describe('sendWithRetry: occupied input box (H1)', () => {
  const RULE = '─'.repeat(40)
  const pane = (box: string, above = 'Claude Code v2.1.0') => `${above}\n${RULE}\n❯ ${box}\n${RULE}\n  ? for shortcuts\n`
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
  })

  // 0.5.2: other text is pasted onto (no 'box-occupied'); old content must not pass the echo check
  it('human draft → pasted onto it, one Enter, submitted (boxState other)', async () => {
    const text = 'Tdraft02 agent message'
    let pasted = false, entered = false
    vi.mocked(tmux.pasteTextBracketed).mockImplementation(async () => { pasted = true })
    vi.mocked(tmux.sendEnter).mockImplementation(async () => { entered = true })
    vi.mocked(tmux.capturePane).mockImplementation(async () =>
      entered ? pane('', `Claude Code v2.1.0\n> HUMANDRAFT ${text}\n● ok`) : pane(pasted ? `HUMANDRAFT ${text}` : 'HUMANDRAFT'))
    const r = await sendWithRetry('s', text, { youngSessionMs: 0 })
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true, boxState: 'other', attempts: 1 })
    expect(r.reason).toBeUndefined()
    expect(tmux.pasteTextBracketed).toHaveBeenCalledTimes(1)
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })

  it('stale paste fold in the box, our paste never shows → lost/no-echo, no Enter (the fold is no echo)', async () => {
    vi.mocked(tmux.pasteTextBracketed).mockResolvedValue(undefined)
    vi.mocked(tmux.capturePane).mockResolvedValue(pane('[Pasted text #1 +40 lines]'))
    const r = await sendWithRetry('s', 'Tfold01 short message', { youngSessionMs: 0 })
    expect(r).toMatchObject({ outcome: 'lost', reason: 'no-echo', delivered: false })
    expect(tmux.sendEnter).not.toHaveBeenCalled()
  })

  it('box already holds exactly our text → no paste, one Enter (submitIfBox), reusedBox', async () => {
    const text = 'Treuse01 the stuck agent message'
    let entered = false
    vi.mocked(tmux.sendEnter).mockImplementation(async () => { entered = true })
    vi.mocked(tmux.capturePane).mockImplementation(async () =>
      entered ? pane('', `Claude Code v2.1.0\n> ${text}\n● ok`) : pane(text))
    const r = await sendWithRetry('s', text, { youngSessionMs: 0 })
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true, reusedBox: true, boxState: 'ours', attempts: 1 })
    expect(tmux.pasteTextBracketed).not.toHaveBeenCalled()
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })
})

describe('sendText', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should send text without Enter', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.pasteText).mockResolvedValue(undefined)

    const result = await sendText('test-session', 'partial text')

    expect(result.success).toBe(true)
    expect(tmux.pasteText).toHaveBeenCalledWith('test-session', 'partial text')
    expect(tmux.sendEnter).not.toHaveBeenCalled()
  })

  it('should fail if session does not exist', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(false)

    const result = await sendText('nonexistent', 'text')

    expect(result.success).toBe(false)
    expect(result.error).toContain('does not exist')
  })
})

describe('sendEnterWithVerify', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should send Enter once and skip verify when skipVerify=true', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane).mockResolvedValueOnce('before')
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendEnterWithVerify('test-session', 'prefix', { skipVerify: true })

    expect(result.success).toBe(true)
    expect(result.verified).toBe(false)
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })

  it('should send Enter and verify when skipVerify=false', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane)
      .mockResolvedValueOnce('before')
      .mockResolvedValueOnce('> prefix text')  // changed from before
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendEnterWithVerify('test-session', 'prefix', {
      skipVerify: false,
      verifyDelay: 0
    })

    expect(result.success).toBe(true)
    expect(result.verified).toBe(true)
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })

  it('should soft-fail when verify cannot confirm (no Enter retry)', async () => {
    vi.mocked(tmux.hasSession).mockResolvedValue(true)
    vi.mocked(tmux.capturePane).mockResolvedValue('static-content-xyz')
    vi.mocked(tmux.sendEnter).mockResolvedValue(undefined)

    const result = await sendEnterWithVerify('test-session', 'nonexistent-check', {
      skipVerify: false,
      maxRetries: 2,
      verifyDelay: 0,
      retryDelay: 0
    })

    // Soft-fail: success=true, verified=false
    expect(result.success).toBe(true)
    expect(result.verified).toBe(false)
    // Enter sent exactly once — never retried
    expect(tmux.sendEnter).toHaveBeenCalledTimes(1)
  })
})

describe('verifyDelivery', () => {
  it('should verify when pane changed (midContent !== afterContent)', () => {
    const result = verifyDelivery('before state', 'after state', 'irrelevant')

    expect(result.verified).toBe(true)
    expect(result.reason).toBe('pane_changed')
  })

  it('should verify when checkText is visible in afterContent', () => {
    const content = 'some output here'
    const result = verifyDelivery(content, content, 'some output')

    // midContent === afterContent, but checkText is visible
    expect(result.verified).toBe(true)
    expect(result.reason).toBe('text_visible')
  })

  it('should not verify when no change and text not visible', () => {
    const result = verifyDelivery('same', 'same', 'missing text')

    expect(result.verified).toBe(false)
  })
})

describe('hasMessagePattern', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should return true when pattern exists', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue('line1\n> found\nline3')

    const result = await hasMessagePattern('test', '> found')

    expect(result).toBe(true)
  })

  it('should return false when pattern not found', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue('no match')

    const result = await hasMessagePattern('test', 'missing')

    expect(result).toBe(false)
  })
})

describe('waitForIdle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(tmux.sleep).mockResolvedValue(undefined)
  })

  it('should detect idle when content stabilizes', async () => {
    let callCount = 0
    vi.mocked(tmux.capturePane).mockImplementation(async () => {
      callCount++
      if (callCount <= 2) return 'changing'
      return 'stable content'
    })

    const result = await waitForIdle('test', {
      pollInterval: 0,
      stableChecks: 2,
      timeout: 10000
    })

    expect(result.idle).toBe(true)
    expect(result.lastContent).toBe('stable content')
  })

  it('should timeout when content keeps changing', async () => {
    let counter = 0
    vi.mocked(tmux.capturePane).mockImplementation(async () => `change-${counter++}`)

    const result = await waitForIdle('test', {
      pollInterval: 0,
      timeout: 50
    })

    expect(result.idle).toBe(false)
    expect(result.timedOut).toBe(true)
  })
})

describe('waitForPattern', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(tmux.sleep).mockResolvedValue(undefined)
  })

  it('should detect pattern appearance', async () => {
    let callCount = 0
    vi.mocked(tmux.capturePane).mockImplementation(async () => {
      callCount++
      if (callCount < 3) return 'waiting...'
      return 'waiting...\n> done'
    })

    const result = await waitForPattern('test', '> done', {
      pollInterval: 0,
      timeout: 10000
    })

    expect(result.matched).toBe(true)
    expect(result.idle).toBe(true)
  })

  it('should support regex patterns', async () => {
    vi.mocked(tmux.capturePane).mockResolvedValue('status: OK 200')

    const result = await waitForPattern('test', /status:\s+OK\s+\d+/, {
      pollInterval: 0,
      timeout: 1000
    })

    expect(result.matched).toBe(true)
  })
})
