/**
 * approverScreen — where approver (judge) sessions run, and whether one is
 * ready to receive a request.
 *
 * 2026-10-10: the approver was started in the WORKER's folder (`-w`). In an
 * untrusted folder Claude Code shows its trust dialog (default `❯ No, exit`);
 * the judge request + backup Enter pressed "No, exit", claude quit, and every
 * judgment escalated as "approver session gone". Now:
 *   - approvers always start in one fixed, neutral folder (they use no tools,
 *     so the location does not matter; the worker repo's .claude settings are
 *     not read either);
 *   - a trust dialog is NEVER auto-accepted. If the approver pane shows the
 *     trust dialog or any other dialog, the request is not sent (no keys at
 *     all) and the caller escalates with the reason.
 */
import { mkdirSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** Fixed neutral working folder of every approver / judge session. */
export function approverWorkspace(): string {
  const dir = join(homedir(), '.ist', 'sbot', 'workspace');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* isesh / the CLI reports a missing folder itself */
  }
  return dir;
}

/**
 * Has the owner accepted Claude Code's folder-trust dialog for the approver
 * folder? READ-ONLY look at Claude's own state file (`$CLAUDE_CONFIG_DIR/.claude.json`
 * or `~/.claude.json`); sbot never writes it. null = cannot tell.
 */
export function approverWorkspaceTrusted(dir: string = approverWorkspace()): boolean | null {
  const file = process.env.CLAUDE_CONFIG_DIR
    ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : join(homedir(), '.claude.json');
  try {
    const projects = (JSON.parse(readFileSync(file, 'utf-8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects;
    return projects?.[dir]?.hasTrustDialogAccepted === true;
  } catch {
    return null;
  }
}

/** Escalation reason for an approver pane that cannot take a request. */
export function approverBlockedReason(blocker: string, tmuxSession: string): string {
  const base = `approver session shows a ${blocker} — request not sent`;
  if (blocker !== 'folder trust dialog') return `${base} (resolve it in ${tmuxSession})`;
  return `${base}; the approver folder ${approverWorkspace()} is not trusted yet — ` +
    `run \`sbot approver-setup\` once (owner accepts the dialog by hand), then restart the approver: tmux kill-session -t ${tmuxSession}`;
}

const TRUST_RE = /Do you trust the files in this folder|Is this a project you created or one you trust|trust this folder|Quick safety check/i;
// Dialog footers Claude Code puts on the LAST lines of an open dialog/menu.
const DIALOG_FOOTER_RE = /Enter to confirm\s*·\s*Esc to (?:cancel|exit)|Esc to cancel\s*·\s*Tab to amend|Enter to select|Do you want to (?:proceed|allow|make)/i;

/**
 * Why the approver pane cannot take a request now, or null when it can.
 * `screen` should be the VISIBLE pane: only its last lines are checked (a
 * dialog sits at the bottom), so request text echoed higher up never counts.
 * Pure.
 */
/**
 * Screen text from a capture that may carry ANSI escapes (`capture-pane -e`).
 *   dropDim=false → every escape removed, all text kept (plain `-p` text).
 *   dropDim=true  → also drops text drawn in SGR 2 (dim) — Claude Code draws its
 *                   input-box auto-suggestion (ghost text) as `❯ ESC[2m…ESC[0m`;
 *                   it is NOT typed input. Dim runs until SGR 22 / 0 / `ESC[m`.
 * Extended colours (`38;5;n`, `38;2;r;g;b`, 48/58) are skipped, so their `2` is
 * never read as dim. Same logic as send-retry `stripStyled`. A plain capture
 * (no escapes) passes through unchanged. Pure.
 */
export function screenText(raw: string, dropDim = false): string {
  if (!raw.includes('\x1b')) return raw;
  let out = '';
  let dim = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\x1b') {
      const csi = /^\x1b\[([0-9;:?]*)([ -/]*[@-~])/.exec(raw.slice(i, i + 64));
      if (csi) {
        if (csi[2] === 'm') {
          const ps = csi[1] === '' ? ['0'] : csi[1].split(';');
          for (let k = 0; k < ps.length; k++) {
            const p = ps[k];
            if (p === '38' || p === '48' || p === '58') {
              k += ps[k + 1] === '5' ? 2 : ps[k + 1] === '2' ? 4 : 0;
            } else if (p === '0' || p === '' || p === '22') dim = false;
            else if (p === '2') dim = true;
          }
        }
        i += csi[0].length;
        continue;
      }
      const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(raw.slice(i, i + 512));
      if (osc) { i += osc[0].length; continue; }
      if (/^\x1b[()*+][0-9A-Za-z]/.test(raw.slice(i, i + 3))) { i += 3; continue; } // charset select
      i += raw[i + 1] !== undefined && /[@-Z\\-_]/.test(raw[i + 1]) ? 2 : 1; // 2-byte ESC sequence
      continue;
    }
    if (ch === '\n' || !(dropDim && dim)) out += ch;
    i++;
  }
  return out;
}

// A horizontal rule of the input box (plain `────` or a rounded box `╭──╮`/`╰──╯`).
const RULE_RE = /^[─╭╰┌└]─{8,}[─╮╯┐┘]?$/;
const PROMPT_RE = /^[❯>]\s?/;

/**
 * Text of Claude Code's input box on the VISIBLE pane (the box between the
 * last two horizontal rules at the bottom), or null when no box is found.
 * Prompt markers (`❯`/`>`) and box sides (`│`) are stripped. `screen` may be
 * an ANSI capture: dim text (the auto-suggestion) is not input and is dropped.
 * Pure.
 */
export function approverInputText(screen: string | null | undefined): string | null {
  if (!screen) return null;
  const lines = screenText(screen, true).split('\n').map((l) => l.trim());
  const rules: number[] = [];
  lines.forEach((l, i) => { if (RULE_RE.test(l)) rules.push(i); });
  let box: string[];
  if (rules.length >= 2) {
    box = lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]);
  } else {
    // No full box visible: fall back to the last prompt line onward.
    let p = -1;
    lines.forEach((l, i) => { if (PROMPT_RE.test(l)) p = i; });
    if (p < 0) return null;
    box = lines.slice(p, rules.length === 1 && rules[0] > p ? rules[0] : undefined);
  }
  return box
    .map((l) => l.replace(/^│\s?/, '').replace(/\s?│$/, '').replace(PROMPT_RE, ''))
    .join('\n')
    .trim();
}

/**
 * Does the approver's input box still hold an sbot request (not submitted)?
 * Markers: this request's nonce, the request header lines, or the paste
 * placeholder Claude Code shows for a bracketed paste (`[Pasted text #1 …]`).
 * Pure.
 */
export function approverInputHoldsRequest(
  screen: string | null | undefined,
  nonce?: string
): boolean {
  const box = approverInputText(screen);
  if (!box) return false;
  if (nonce && box.includes(nonce)) return true;
  return /\[SBOT_REQ\]|\[PERMISSION REQUEST\]|\[Pasted text/.test(box);
}

/**
 * Is the approver CLI working on something right now? Claude Code shows
 * `esc to interrupt` on its status line while a turn runs; Esc would then
 * INTERRUPT that turn, so input-box recovery never presses Esc on a busy pane.
 * Only the last lines are checked (request text higher up never counts). Pure.
 */
export function approverBusy(screen: string | null | undefined): boolean {
  if (!screen) return false;
  // Escapes removed, dim text KEPT (a status line may be drawn dim).
  const tail = screenText(screen).split('\n').filter((l) => l.trim() !== '').slice(-8);
  return tail.some((l) => /esc to interrupt/i.test(l));
}

export function approverBlocker(screen: string | null | undefined): string | null {
  if (!screen) return null;
  // Escapes removed, dim text KEPT (dialog footers may be drawn dim).
  const lines = screenText(screen).split('\n').filter((l) => l.trim() !== '');
  const tail = lines.slice(-14);
  if (tail.some((l) => TRUST_RE.test(l))) return 'folder trust dialog';
  if (tail.slice(-6).some((l) => DIALOG_FOOTER_RE.test(l))) return 'dialog';
  return null;
}
