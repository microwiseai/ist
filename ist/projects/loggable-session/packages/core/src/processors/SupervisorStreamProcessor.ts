/**
 * SupervisorStreamProcessor — the win32 log processor (T-b3).
 *
 * The Linux processors stream pane output via `tmux pipe-pane` into a raw file watched with
 * fs.watch. Windows/ConPTY has no pipe-pane; instead the ConPTY supervisor daemon OWNS each
 * session's pty and tees its output to subscribers over a named pipe. This processor connects a
 * PipeClient to that daemon, subscribes to the session, feeds every onData chunk into the same
 * TerminalEmulator the Linux path uses, and writes the cleaned transcript to the .txt log
 * (debounced 50ms) — the pipe-pane-equivalent tee. Initial screen is seeded from a capture.
 *
 * ILogProcessor.start() is SYNCHRONOUS (returns a pid). connect()/subscribe() are async, so they
 * run in the BACKGROUND (fire-and-forget) exactly like the Linux path's detached streamer — start
 * returns immediately with a synthetic pid (this host process). No sync→async ripple.
 *
 * loggable-core is CommonJS; @ist/conpty-supervisor is ESM-only → loaded via `import()` (Node
 * 22.12+ require-of-ESM in the CJS build; native import in the vitest transform), same idiom as
 * terminal-backend-bridge. Types come via a type-only import (erased); no build-time native dep.
 */

import * as fs from 'fs'
import { ILogProcessor } from './ILogProcessor'
import { TerminalEmulator } from '../TerminalEmulator'
import type { PipeClient } from '@ist/conpty-supervisor'

export class SupervisorStreamProcessor implements ILogProcessor {
  private client?: PipeClient
  private readonly emulator = new TerminalEmulator(200, 5000)
  private writeTimer?: ReturnType<typeof setTimeout>
  private txtFile = ''
  private stopped = false

  start(txtFile: string, session: string): number {
    this.txtFile = txtFile
    this.stopped = false
    // Kick off connect + subscribe in the background (start() must stay sync — §2.2).
    void this.begin(session).catch((err) =>
      console.warn(`[supervisor-stream] ${err instanceof Error ? err.message : err}`),
    )
    // Synthetic pid: the stream is hosted in THIS process (no detached child on win32).
    return process.pid
  }

  private async begin(session: string): Promise<void> {
    const mod = (await import('@ist/conpty-supervisor')) as typeof import('@ist/conpty-supervisor')
    const client = new mod.PipeClient()
    this.client = client
    await client.connect()
    if (this.stopped) {
      client.close()
      return
    }
    // Seed the initial screen (capture-pane -S equivalent) so the log isn't empty pre-stream.
    try {
      const cap = await client.capture(session, { lines: 2000 })
      if (cap?.content) {
        this.emulator.write(cap.content)
        this.scheduleFlush()
      }
    } catch {
      /* session may have no output yet */
    }
    // pipe-pane-equivalent tee: every pty chunk → emulator → debounced .txt write.
    await client.subscribe(session, (chunk: string) => {
      if (this.stopped) return
      this.emulator.write(chunk)
      this.scheduleFlush()
    })
  }

  private scheduleFlush(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      this.flush()
    }, 50)
  }

  private flush(): void {
    try {
      fs.writeFileSync(this.txtFile, this.emulator.getOutput())
    } catch {
      /* best-effort log write */
    }
  }

  stop(_session: string): void {
    this.stopped = true
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = undefined
    }
    this.flush() // final flush of the accumulated transcript
    try {
      this.client?.close()
    } catch {
      /* already closed */
    }
    this.client = undefined
  }
}
