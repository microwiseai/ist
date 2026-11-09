/**
 * Regression gate (1): the arguments tmux receives are BYTE-IDENTICAL to ≤0.4.1.
 *
 * LEGACY below holds the 0.4.1 exec strings verbatim (`git show v0.4.1:src/tmux.ts`). The oracle
 * is a real bash (`legacyArgv`), so the expected argv is exactly what tmux got from `exec(<string>)`.
 * 0.5.0 runs tmux through @ist/terminal-backend (execFile argv); calls are recorded with the
 * executor seam. Also checks call order, call count, and the temp-file bytes handed to load-buffer.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as tmux from './tmux.js'
import { fakeExecutor, legacyArgv } from './legacyArgv.testutil.js'

// 0.4.1 exec strings, verbatim (only the template literals turned into functions)
const LEGACY = {
  hasSession: (s: string) => `tmux has-session -t =${s}`,
  loadBuffer: (buf: string, file: string) => `tmux load-buffer -b "${buf}" "${file}"`,
  pasteBuffer: (buf: string, s: string) => `tmux paste-buffer -p -b "${buf}" -d -t =${s}:`,
  enter: (s: string) => `tmux send-keys -t =${s}: Enter`,
  escape: (s: string) => `tmux send-keys -t =${s}: Escape`,
  key: (s: string, k: string) => `tmux send-keys -t =${s}: ${k}`,
  capture: (s: string) => `tmux capture-pane -t =${s}: -p`,
  list: 'tmux list-sessions -F "#{session_name}"',
  current: 'tmux display-message -p "#S"',
}

const NAMES = ['worker', 'worker-1', 'ist--msg-mgr-tbinv', 'logsession-a_b.c', 'ist--sbot-win-dev-backend-approver']
const KEYS = [
  'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'BSpace', 'Space', 'Home', 'End',
  'PageUp', 'PageDown', 'PgUp', 'PgDn', 'PPage', 'NPage', 'Insert', 'IC', 'Delete', 'DC',
  'F1', 'F12', 'KPEnter', 'KP0', 'C-c', 'C-m', 'M-x', 'S-Up', 'C-M-x', 'y', 'n', 'p', '1', '9', 'escape',
]
const TEXTS = ['hi', 'line1\nline2\nline3', 'quotes "a" \'b\' $(id) `id` $HOME ; | & \\ * ?', '한글 ❯ émoji 🚀', '']

let fileBytes: Record<string, Buffer> = {}
const ex = fakeExecutor((args) => {
  if (args[0] === 'load-buffer') fileBytes[args[3]] = readFileSync(args[3]) // file exists during the call
  if (args[0] === 'capture-pane') return 'pane text\n'
  if (args[0] === 'list-sessions') return 'a\nist--b\n'
  if (args[0] === 'display-message') return 'ist--cur\n'
  return ''
})
tmux._setExecutorForTests(ex)
afterAll(() => tmux._setExecutorForTests(undefined))
beforeEach(() => { ex.reset(); fileBytes = {} })

const BUF_RE = /^ist-\d+-\d+-\d+$/
const TMP_RE = new RegExp(`^${join(tmpdir(), 'tmux-send-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+-[a-z0-9]+\\.txt$`)

/** load-buffer + paste-buffer pair, checked against the legacy strings with the recorded buf/file */
function expectPaste(calls: string[][], s: string, text: string) {
  const [load, paste] = calls
  const buf = load[2]
  const file = load[3]
  expect(buf).toMatch(BUF_RE)
  expect(file).toMatch(TMP_RE)
  expect(load).toEqual(legacyArgv(LEGACY.loadBuffer(buf, file)))
  expect(paste).toEqual(legacyArgv(LEGACY.pasteBuffer(buf, s)))
  expect(fileBytes[file].equals(Buffer.from(text, 'utf-8'))).toBe(true)
}

describe('golden: tmux argv identical to 0.4.1 exec strings', () => {
  for (const s of NAMES) {
    it(`hasSession(${s})`, async () => {
      expect(await tmux.hasSession(s)).toBe(true)
      expect(ex.argvs()).toEqual([legacyArgv(LEGACY.hasSession(s))])
    })

    it(`capturePane(${s})`, async () => {
      expect(await tmux.capturePane(s)).toBe('pane text\n')
      expect(ex.argvs()).toEqual([legacyArgv(LEGACY.capture(s))])
    })

    it(`sendEnter / sendEscape (${s})`, async () => {
      await tmux.sendEnter(s)
      await tmux.sendEscape(s)
      expect(ex.argvs()).toEqual([legacyArgv(LEGACY.enter(s)), legacyArgv(LEGACY.escape(s))])
    })

    for (const text of TEXTS) {
      it(`sendKeys(${s}, ${JSON.stringify(text).slice(0, 20)}): load → paste -p → Enter`, async () => {
        await tmux.sendKeys(s, text, { postPasteDelay: 0 })
        const calls = ex.argvs()
        expect(calls).toHaveLength(3)
        expectPaste(calls, s, text)
        expect(calls[2]).toEqual(legacyArgv(LEGACY.enter(s)))
      })

      it(`sendText(${s}, ${JSON.stringify(text).slice(0, 20)}): load → paste -p`, async () => {
        await tmux.sendText(s, text)
        const calls = ex.argvs()
        expect(calls).toHaveLength(2)
        expectPaste(calls, s, text)
      })
    }
  }

  for (const k of KEYS) {
    it(`sendKey(worker, ${k})`, async () => {
      await tmux.sendKey('worker', k)
      expect(ex.argvs()).toEqual([legacyArgv(LEGACY.key('worker', k))])
    })
  }

  it('listSessions', async () => {
    expect(await tmux.listSessions()).toEqual(['a', 'ist--b'])
    expect(ex.argvs()).toEqual([legacyArgv(LEGACY.list)])
  })

  it('getCurrentSession inside tmux (no IST_SESSION_NAME marker)', async () => {
    const saved = { TMUX: process.env.TMUX, IST_SESSION_NAME: process.env.IST_SESSION_NAME }
    process.env.TMUX = '/tmp/tmux-1000/default,1,0'
    delete process.env.IST_SESSION_NAME
    try {
      expect(await tmux.getCurrentSession()).toBe('ist--cur')
      expect(ex.argvs()).toEqual([legacyArgv(LEGACY.current)])
      ex.reset()
      delete process.env.TMUX
      expect(await tmux.getCurrentSession()).toBeNull()
      expect(ex.argvs()).toEqual([])
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('sendLiteral (new): argv identical to `imessenger key` literal text (keyCommand.typeText)', async () => {
    const text = 'Enter "q" $(id) `id` $HOME ; |'
    await tmux.sendLiteral('worker', text)
    expect(ex.argvs()).toEqual([['send-keys', '-t', '=worker:', '-l', '--', text]])
  })
})

describe('error semantics kept from 0.4.1', () => {
  const failing = fakeExecutor(() => { throw new Error("can't find session") })
  beforeEach(() => { failing.reset(); tmux._setExecutorForTests(failing) })
  afterAll(() => tmux._setExecutorForTests(ex))

  it('hasSession → false, listSessions → [], getCurrentSession → null on tmux failure', async () => {
    expect(await tmux.hasSession('worker')).toBe(false)
    expect(await tmux.listSessions()).toEqual([])
    const saved = process.env.TMUX
    process.env.TMUX = 'x'
    try { expect(await tmux.getCurrentSession()).toBeNull() } finally {
      if (saved === undefined) delete process.env.TMUX
      else process.env.TMUX = saved
    }
  })

  it('capturePane rejects for a missing session (backend throwOnError) — only the capture argv, no has-session re-check', async () => {
    await expect(tmux.capturePane('worker')).rejects.toThrow()
    expect(failing.argvs()).toEqual([legacyArgv(LEGACY.capture('worker'))])
  })

  it('send* reject on tmux failure', async () => {
    await expect(tmux.sendKeys('worker', 'x', { postPasteDelay: 0 })).rejects.toThrow()
    await expect(tmux.sendText('worker', 'x')).rejects.toThrow()
    await expect(tmux.sendEnter('worker')).rejects.toThrow()
    await expect(tmux.sendKey('worker', 'y')).rejects.toThrow()
  })

  it('capturePane of an existing but empty pane → ""', async () => {
    const empty = fakeExecutor(() => '')
    tmux._setExecutorForTests(empty)
    expect(await tmux.capturePane('worker')).toBe('')
  })
})
