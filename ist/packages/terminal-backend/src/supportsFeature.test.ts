/**
 * Task 11 (interface-v1 §7-8 (a), R-CAP): supportsFeature is an ALLOWLIST on every backend.
 * Known names → their declared true/false; ANY name outside the TerminalFeature list → false
 * (an older/newer mismatch must never read as "supported"). Prototype keys are not features.
 */
import { describe, it, expect } from 'vitest'
import { TmuxBackend } from './tmux/TmuxBackend.js'
import { ConPtyBackend } from './conpty/ConPtyBackend.js'
import type { TerminalFeature } from './interface.js'

/** The full 0.4 feature table — adding a feature means adding it here with BOTH answers. */
const TABLE: Record<TerminalFeature, { tmux: boolean; conpty: boolean }> = {
  create: { tmux: true, conpty: true },
  'attach-external': { tmux: true, conpty: false },
  'attach-interactive': { tmux: true, conpty: true },
  'send-keys': { tmux: true, conpty: true },
  capture: { tmux: true, conpty: true },
  scrollback: { tmux: true, conpty: true },
  stream: { tmux: true, conpty: true },
  list: { tmux: true, conpty: true },
  kill: { tmux: true, conpty: true },
  'paste-buffer': { tmux: true, conpty: false },
  'set-option': { tmux: true, conpty: false },
  'set-environment': { tmux: true, conpty: false },
  rename: { tmux: true, conpty: true },
  panes: { tmux: true, conpty: false },
  'paste-bracketed': { tmux: true, conpty: true },
  'send-literal': { tmux: true, conpty: true },
  'session-info': { tmux: true, conpty: true },
  'capture-join': { tmux: true, conpty: true },
  'output-log': { tmux: true, conpty: true },
  'watch-raw': { tmux: false, conpty: true },
  'global-option': { tmux: true, conpty: false },
  'list-panes': { tmux: true, conpty: true },
}

const UNKNOWN = [
  'create-log-file', // reverted in 03cc902 → must not read as supported
  'requireCapabilities',
  'no-such-feature',
  '',
  'CREATE',
  'constructor',
  'toString',
  '__proto__',
  'hasOwnProperty',
]

const backends = {
  tmux: () => new TmuxBackend(),
  conpty: () => new ConPtyBackend({ mode: 'daemon', autoStartDaemon: false }),
} as const

for (const [kind, make] of Object.entries(backends) as Array<[keyof typeof backends, () => TmuxBackend | ConPtyBackend]>) {
  describe(`${kind}: supportsFeature allowlist`, () => {
    const b = make()

    it('every known feature returns exactly its declared boolean', () => {
      for (const [f, want] of Object.entries(TABLE) as Array<[TerminalFeature, { tmux: boolean; conpty: boolean }]>) {
        expect(b.supportsFeature(f), f).toBe(want[kind])
      }
    })

    it('unknown names (incl. prototype keys) → false, strictly boolean', () => {
      for (const f of UNKNOWN) {
        expect(b.supportsFeature(f as TerminalFeature), JSON.stringify(f)).toBe(false)
      }
    })
  })
}
