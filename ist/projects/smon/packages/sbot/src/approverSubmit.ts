import { spawn } from 'child_process';

/**
 * `imessenger submit <session> --text-stdin` (messenger-cli ≥0.8.2): press Enter
 * once, only if the session's input box holds this text. Nothing is typed, so a
 * call can never paste a request twice.
 *
 * Exit codes used by the caller: 0 done (Enter pressed, or the text was already
 * queued), 3 still in the box after Enter, 9 the box is empty or holds other text
 * (no Enter). Any other code or a failed call: not submitted.
 *
 * Limit of the check: a folded paste (`[Pasted text #N +k lines]`) is matched by
 * its line count only (±1), not by content.
 */
export interface SubmitAttempt {
  /** null = no exit code (not installed, or timed out). */
  exitCode: number | null;
  error?: string;
}

/** Above the CLI's own worst case: 45 s input-lock wait + about 3.5 s of checks. */
export const SUBMIT_TIMEOUT_MS = 60_000;

/** Resolves with the exit code, never rejects. Async: the caller is a daemon watching other sessions. */
export function runImessengerSubmit(session: string, text: string, timeoutMs = SUBMIT_TIMEOUT_MS): Promise<SubmitAttempt> {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (a: SubmitAttempt): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(a);
    };
    try {
      const command = process.env.SMON_IMESSENGER_BIN || 'imessenger';
      // detached → own process group, so a hang kill also reaches grandchildren.
      const child = spawn(command, ['submit', session, '--text-stdin'], {
        stdio: ['pipe', 'ignore', 'pipe'],
        detached: true,
        env: { ...process.env, IST_MESSENGER_CALLER: 'sbot' },
      });
      timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
        done({ exitCode: null, error: `timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 500) stderr += d.toString(); });
      child.on('error', (e) => done({ exitCode: null, error: e.message }));
      child.on('close', (code) => done({ exitCode: code, error: stderr.trim() || undefined }));
      child.stdin?.on('error', () => { /* a CLI that exits early: its exit code says why */ });
      // Exactly the request: an added newline changes the line count being matched.
      child.stdin?.end(text);
    } catch (e) {
      done({ exitCode: null, error: e instanceof Error ? e.message : String(e) });
    }
  });
}
