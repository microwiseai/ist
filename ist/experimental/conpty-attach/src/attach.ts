/**
 * attach() — thin entry that wires a real supervisor PipeClient + a WindowsConsole into the bridge.
 *
 * This is what a CLI (or, after promotion, ConPtyBackend.attachInteractive in daemon mode) calls.
 * The PipeClient satisfies AttachClient structurally; `resize` is feature-detected (absent today).
 */

import { PipeClient } from '@ist/conpty-supervisor'
import { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
import { WindowsConsole } from './WindowsConsole.js'
import { SESSION_EXITED, type AttachClient, type ExitReason } from './types.js'

export interface AttachOptions {
  /** Session name as the supervisor knows it (already resolved, e.g. `ist--foo`). */
  name: string
  /** Control-pipe path. Defaults to the supervisor's platform default. */
  pipePath?: string
  /** Override the client (e.g. an in-process Supervisor adapter for direct mode / tests). */
  client?: AttachClient
  detachByte?: number
  log?: (msg: string) => void
  /** P3: how long to keep reconnecting after the router went away. Default 30 s. */
  reconnectTimeoutMs?: number
  /** A6: bare LF → ESC D in the live stream (default true on win32). */
  bareLfAsIndex?: boolean
  /** F1: display title forced on the tab (caller-formatted, relayed verbatim). Default: session name. */
  title?: string
}

/**
 * Connect to the daemon (unless a client is injected), attach, and resolve when the user detaches
 * or the session exits (`[detached from <name>]` / `[session exited]` is printed on the way out).
 * A session that had already ended when attaching rejects with code `SessionExited` (E2) — callers
 * exit non-zero, like for a missing session. With its own client, a lost router connection is
 * reconnected (P3). Always closes the clients it created.
 */
export async function attach(opts: AttachOptions): Promise<ExitReason> {
  const owned = new Set<PipeClient>()
  let client: AttachClient
  const connectNew = async (): Promise<AttachClient> => {
    const c = new PipeClient({ path: opts.pipePath })
    await c.connect()
    owned.add(c)
    return c as unknown as AttachClient
  }
  if (opts.client) {
    client = opts.client
  } else {
    client = await connectNew()
  }

  try {
    const bridge = new ConsoleAttachBridge({
      client,
      name: opts.name,
      stdin: process.stdin,
      stdout: process.stdout,
      console: new WindowsConsole(),
      detachByte: opts.detachByte,
      log: opts.log,
      reconnect: opts.client ? undefined : connectNew,
      reconnectTimeoutMs: opts.reconnectTimeoutMs,
      bareLfAsIndex: opts.bareLfAsIndex,
      title: opts.title,
    })
    const reason = await bridge.run()
    if (bridge.notFound) {
      throw Object.assign(new Error(`session not found: ${opts.name}`), { code: 'SessionNotFoundError', name: 'SessionNotFoundError' })
    }
    if (bridge.endedBeforeAttach) {
      throw Object.assign(new Error(`session exited: ${opts.name}`), { code: SESSION_EXITED, name: 'SessionExitedError' })
    }
    return reason
  } finally {
    for (const c of owned) c.close()
  }
}
