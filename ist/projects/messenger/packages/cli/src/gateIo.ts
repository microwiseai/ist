/**
 * Real system access for the escalation gate (escalationGate.ts): smon live files, /proc,
 * tmux panes, istate. Every failure maps to the fail-closed side (unreadable / no approvers).
 */

import { execFile } from 'child_process'
import { readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import { linuxProc } from './callerGuess.js'
import {
  APPROVERS_KEY, parseApprovalConfig, sameEntry,
  type ApprovalConfig, type IdentityIo, type LiveIo, type StableAllow,
} from './escalationGate.js'

const execFileAsync = promisify(execFile)

/** smon-core defaultLiveStateDir(): $SMON_LIVE_DIR or ~/.ist/smon/live */
export function liveDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SMON_LIVE_DIR || join(homedir(), '.ist', 'smon', 'live')
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function realLiveIo(dir = liveDir(), now = Date.now()): LiveIo {
  return {
    list: () => {
      try {
        return readdirSync(dir)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw e
      }
    },
    read: (name) => readFileSync(join(dir, name), 'utf-8'),
    isAlive: pidAlive,
    now,
  }
}

/** Runs a program and returns stdout (injectable for tests). */
export type Runner = (file: string, args: string[]) => Promise<string>
export const defaultRunner: Runner = async (file, args) => (await execFileAsync(file, args, { timeout: 5000 })).stdout

/** Identity io: pane map + $TMUX_PANE session are read once, up front. */
export async function realIdentityIo(run: Runner = defaultRunner, env: NodeJS.ProcessEnv = process.env): Promise<IdentityIo> {
  const panes = new Map<number, string>()
  try {
    const out = await run('tmux', ['list-panes', '-a', '-F', '#{pane_pid}\t#{session_name}'])
    for (const line of out.split('\n')) {
      const [pid, s] = line.split('\t')
      if (pid && s) panes.set(Number(pid), s)
    }
  } catch { /* tmux unreachable: no pane identity */ }
  let envSession: string | null = null
  if (env.TMUX_PANE) {
    try { envSession = (await run('tmux', ['display-message', '-p', '-t', env.TMUX_PANE, '#{session_name}'])).trim() || null } catch { envSession = null }
  }
  return {
    ppidOf: (pid) => linuxProc.ppidOf(pid),
    cmdline: (pid) => linuxProc.cmdline(pid),
    panes: () => panes,
    envPaneSession: () => envSession,
  }
}

/** istate global `approval-approvers`; null when missing, unreadable or malformed. */
export async function readApprovalConfig(run: Runner = defaultRunner): Promise<ApprovalConfig | null> {
  try {
    return parseApprovalConfig(JSON.parse(await run('istate', ['get', APPROVERS_KEY, '--scope', 'global'])))
  } catch {
    return null
  }
}

export type ConsumeResult = { ok: true } | { ok: false; error: string }

/**
 * Mark a stableAllow entry used: re-read the key, set usedAt on the same entry, write it back
 * (istate writes atomically; global writes need --allow-global + --reason; --durable keeps the
 * key a durable contract).
 */
export async function consumeStableAllow(entry: StableAllow, now: number, run: Runner = defaultRunner): Promise<ConsumeResult> {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(await run('istate', ['get', APPROVERS_KEY, '--scope', 'global']))
  } catch (e) {
    return { ok: false, error: `read: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }
  }
  if (!parseApprovalConfig(raw)) return { ok: false, error: 'key is malformed now' }
  const list = raw.stableAllow as StableAllow[]
  const i = list.findIndex((e) => sameEntry(e, entry))
  if (i < 0) return { ok: false, error: 'entry no longer in the key' }
  if (list[i].usedAt != null) return { ok: false, error: `entry already used at ${list[i].usedAt}` }
  list[i] = { ...list[i], usedAt: now }
  try {
    await run('istate', ['set', APPROVERS_KEY, JSON.stringify(raw), '--scope', 'global', '--allow-global',
      '--reason', `imessenger key: stableAllow used (${entry.session} ${entry.sig})`, '--durable'])
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `write: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}` }
  }
}
