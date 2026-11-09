/**
 * Test temp dirs (tmux-dip rule, win-dev): every test uses its own mkdtemp directory under
 * os.tmpdir() and may delete ONLY that directory — guarded in code: the path must resolve under
 * os.tmpdir() and its basename must start with the prefix the test created it with.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function makeTmp(prefix: string): string {
  if (!/^[A-Za-z0-9._-]+-$/.test(prefix)) throw new Error(`makeTmp: bad prefix ${prefix}`);
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Remove a dir made by makeTmp(prefix) — refuses anything else. */
export function removeTmp(dir: string, prefix: string): void {
  const root = path.resolve(os.tmpdir());
  const abs = path.resolve(dir);
  if (path.dirname(abs) !== root || !path.basename(abs).startsWith(prefix) || path.basename(abs) === prefix) {
    throw new Error(`removeTmp: refusing to delete ${abs} (not ${root}/${prefix}*)`);
  }
  fs.rmSync(abs, { recursive: true, force: true });
}

/** Empty a makeTmp dir's contents (same guard), keeping the dir itself. */
export function resetTmp(dir: string, prefix: string): void {
  removeTmp(dir, prefix);
  fs.mkdirSync(dir);
}
