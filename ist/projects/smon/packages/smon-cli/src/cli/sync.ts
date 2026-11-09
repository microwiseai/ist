/**
 * sync command — reconcile every running watch daemon NOW (pattern-based live watch).
 *
 * Each current daemon re-lists running sessions on its own poll anyway; `smon sync`
 * sends it SIGUSR2 so it does that immediately: stopped sessions are removed, new
 * running matches of its patterns are added, sessions whose owner left are taken
 * over by the next-earliest registration, and a daemon whose manager stopped exits.
 * Legacy daemons (no `entries` in their state) do not handle SIGUSR2 and are skipped.
 */
import { Command } from 'commander'
import { listRunningInstances, type SmonState } from '../state/index.js'

export interface SyncResult {
  signalled: number[]
  skipped: { pid: number; reason: string }[]
  failed: { pid: number; error: string }[]
}

export function syncDaemons(
  instances: SmonState[] = listRunningInstances(),
  kill: (pid: number, sig: NodeJS.Signals) => void = (pid, sig) => { process.kill(pid, sig) },
): SyncResult {
  const out: SyncResult = { signalled: [], skipped: [], failed: [] }
  for (const inst of instances) {
    if (inst.kind === 'collector') {
      out.skipped.push({ pid: inst.pid, reason: 'prompt collector' })
      continue
    }
    if (!inst.entries) {
      out.skipped.push({ pid: inst.pid, reason: `legacy daemon (version ${inst.version ?? 'unknown'}) — no live pattern watch; restart it with the current smon` })
      continue
    }
    try {
      kill(inst.pid, 'SIGUSR2')
      out.signalled.push(inst.pid)
    } catch (e) {
      out.failed.push({ pid: inst.pid, error: (e as Error)?.message ?? String(e) })
    }
  }
  return out
}

export function registerSyncCommand(program: Command): void {
  program
    .command('sync')
    .description('Reconcile all watch daemons now: remove stopped sessions, add new running pattern matches, hand over sessions whose owner left')
    .option('--json', 'Machine-readable result')
    .action((options: { json?: boolean }) => {
      const r = syncDaemons()
      if (options.json) {
        process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        return
      }
      if (r.signalled.length === 0 && r.skipped.length === 0 && r.failed.length === 0) {
        console.log('No smon instances running')
        return
      }
      if (r.signalled.length > 0) console.log(`sync: signalled ${r.signalled.length} daemon(s): PID ${r.signalled.join(', ')} — see 'smon status' in a moment`)
      for (const s of r.skipped) console.log(`  skipped PID ${s.pid}: ${s.reason}`)
      for (const f of r.failed) console.log(`  failed PID ${f.pid}: ${f.error}`)
      if (r.failed.length > 0) process.exitCode = 1
    })
}
