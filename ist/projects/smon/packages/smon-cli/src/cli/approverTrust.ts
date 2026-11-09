/**
 * sbot approver one-time setup — discoverability (smon-cli 0.8.6).
 *
 * sbot >= 2.6.5 starts every approver (Tier B judge) in ONE neutral folder
 * (approverWorkspace(), ~/.ist/sbot/workspace). Claude Code shows its
 * folder-trust dialog there until the owner accepts it once by hand
 * (`sbot approver-setup`). Until then every bot judgment escalates.
 *
 * smon only READS: approverWorkspaceTrusted() looks at Claude's state file;
 * nothing here writes it or answers a dialog.
 *
 * Stale approvers: approver sessions started by an older sbot run in a worker
 * folder (pane cwd ≠ approverWorkspace()); they must be restarted
 * (`tmux kill-session -t <it>`; sbot starts a fresh one on the next judgment).
 */

import { execFileSync } from 'child_process'
import { approverWorkspace, approverWorkspaceTrusted } from '@ist/sbot'

export const APPROVER_SETUP_COMMAND = 'sbot approver-setup'

export interface ApproverTrust {
  /** true = trusted · false = not trusted · null = cannot tell (Claude state file unreadable). */
  trusted: boolean | null
  workspace: string
}

/** Read-only trust check of the approver folder. Never throws. */
export function readApproverTrust(
  deps: { workspace?: () => string; isTrusted?: (dir: string) => boolean | null } = {},
): ApproverTrust {
  let workspace = ''
  try { workspace = (deps.workspace ?? approverWorkspace)() } catch { /* unknown */ }
  let trusted: boolean | null = null
  try { trusted = (deps.isTrusted ?? approverWorkspaceTrusted)(workspace) } catch { trusted = null }
  return { trusted: trusted === true ? true : trusted === false ? false : null, workspace }
}

/** 'trusted' | 'untrusted (sbot approver-setup)' | 'unknown (…)'. Pure. */
export function formatApproverTrust(t: ApproverTrust): string {
  if (t.trusted === true) return `trusted (${t.workspace})`
  if (t.trusted === false) return `untrusted — run once: ${APPROVER_SETUP_COMMAND} (${t.workspace})`
  return `unknown — cannot read Claude's state file; if bot judgments escalate with "folder trust dialog", run once: ${APPROVER_SETUP_COMMAND} (${t.workspace})`
}

/**
 * Does this daemon consult the sbot approver (and is it a Claude approver,
 * the only CLI with the folder-trust dialog)? Pure.
 */
export function usesClaudeApprover(o: { mode: string; notifyOnly: boolean; approverCli?: string }): boolean {
  if (o.notifyOnly) return false
  if (o.mode !== 'bot' && o.mode !== 'bot-first') return false
  return !o.approverCli || o.approverCli === 'claude'
}

/** Warning for the terminal / one manager notice when trust is not confirmed; null when trusted. Pure. */
export function approverTrustWarning(t: ApproverTrust): string | null {
  if (t.trusted === true) return null
  const what = t.trusted === false
    ? `the sbot approver folder ${t.workspace} is NOT trusted by Claude Code yet`
    : `cannot tell whether the sbot approver folder ${t.workspace} is trusted (Claude state file unreadable)`
  return `${what} — bot judgments will escalate (the approver stops at the folder-trust dialog). ` +
    `One-time setup by the owner (accepts the dialog by hand): ${APPROVER_SETUP_COMMAND}. smon never accepts it for you.`
}

export interface ApproverPane {
  /** tmux session name, e.g. ist--sbot-edu-mgr-approver */
  tmuxSession: string
  cwd: string
}

export interface StaleApprover extends ApproverPane {
  /** Restart command (sbot starts a fresh approver in the right folder on the next judgment). */
  restart: string
}

const APPROVER_TMUX_RE = /^ist--sbot-.+-approver$/

/** Approver tmux sessions with their active pane's cwd. Never throws ([] without tmux). */
export function listApproverPanes(): ApproverPane[] {
  let out = ''
  try {
    out = execFileSync('tmux', ['list-sessions', '-F', '#{session_name}\t#{pane_current_path}'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    })
  } catch {
    return []
  }
  return parseApproverPanes(out)
}

/** Parse `tmux list-sessions -F '#{session_name}\t#{pane_current_path}'`. Pure. */
export function parseApproverPanes(out: string): ApproverPane[] {
  const panes: ApproverPane[] = []
  for (const line of out.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const tmuxSession = line.slice(0, tab).trim()
    if (!APPROVER_TMUX_RE.test(tmuxSession)) continue
    panes.push({ tmuxSession, cwd: line.slice(tab + 1).trim() })
  }
  return panes
}

const norm = (p: string): string => p.replace(/\/+$/, '')

/** Approvers whose pane cwd is not the neutral approver folder (started by sbot < 2.6.5). Pure. */
export function findStaleApprovers(panes: ApproverPane[], workspace: string): StaleApprover[] {
  if (!workspace) return []
  return panes
    .filter((p) => norm(p.cwd) !== norm(workspace))
    .map((p) => ({ ...p, restart: `tmux kill-session -t ${p.tmuxSession}` }))
}
