/**
 * Escalation detail files for the single-line manager message.
 *
 * NOTE: same file layout, permissions and retention as @ist/smon-core
 * src/escalationLine.ts (writeDetailFile / pruneDetailFiles); keep in sync.
 *   <dir>/<session>-<YYYYMMDD-HHMMSS-mmm>.txt, dir 0700, file 0600,
 *   files older than 7 days removed, newest 50 per session kept.
 */

import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export const DEFAULT_ESCALATION_DIR = join(homedir(), '.ist', 'smon', 'escalations');
export const DETAIL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DETAIL_MAX_PER_SESSION = 50;
const FILE_NAME = /^(.+)-(\d{8}-\d{6}-\d{3})\.txt$/;

/** Remove files older than maxAgeMs; keep the newest maxPerSession per session. Never throws. */
export function pruneDetailFiles(
  dir: string,
  now: number = Date.now(),
  maxAgeMs: number = DETAIL_MAX_AGE_MS,
  maxPerSession: number = DETAIL_MAX_PER_SESSION
): number {
  let removed = 0;
  try {
    const bySession = new Map<string, { name: string; ts: string }[]>();
    for (const name of readdirSync(dir)) {
      const m = FILE_NAME.exec(name);
      if (!m) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > maxAgeMs) { unlinkSync(path); removed++; continue; }
      } catch { continue; }
      const list = bySession.get(m[1]) ?? [];
      list.push({ name, ts: m[2] });
      bySession.set(m[1], list);
    }
    for (const list of bySession.values()) {
      list.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
      for (const old of list.slice(maxPerSession)) {
        try { unlinkSync(join(dir, old.name)); removed++; } catch { /* ignore */ }
      }
    }
  } catch { /* dir missing / unreadable */ }
  return removed;
}

/** Write `body` to <dir>/<session>-<ts>.txt (0700/0600) and prune. Returns the path or null. */
export function writeDetailFile(dir: string, session: string, body: string, now: Date = new Date()): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* not ours — still try to write */ }
    const ts = now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '') + '-' + String(now.getUTCMilliseconds()).padStart(3, '0');
    const path = join(dir, `${session.replace(/[^\w.-]/g, '_')}-${ts}.txt`);
    writeFileSync(path, body.endsWith('\n') ? body : body + '\n', { encoding: 'utf-8', mode: 0o600 });
    pruneDetailFiles(dir, now.getTime());
    return path;
  } catch {
    return null;
  }
}
