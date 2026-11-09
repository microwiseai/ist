/**
 * D17 (win-dev architecture/decisions.md): inside a VS Code integrated terminal,
 * `isesh start` makes session tabs show the session name instead of `node` by
 * inserting `terminal.integrated.tabs.title = ${sequence}` when the key is absent.
 *
 * Contract: never fails `isesh start` — every error becomes at most one warning
 * line on stderr. Opt out with ISESH_NO_VSCODE_CONFIG=1.
 */

type AutoTabTitleResult = import('@ist/vscode-config').AutoTabTitleResult;
type Ensure = () => Promise<AutoTabTitleResult>;

const DEFAULT_TIMEOUT_MS = 2000;

/** Load the ESM-only library lazily (module=NodeNext keeps import() as a real dynamic import in CJS). */
const defaultEnsure: Ensure = async () => {
  const mod = await import('@ist/vscode-config');
  return mod.ensureTerminalTabTitleForCurrentVSCode();
};

/** Render user-facing lines for a result (pure; exported for tests). */
export function formatTabTitleNotices(result: AutoTabTitleResult): string[] {
  const lines: string[] = [];
  for (const r of result.results) {
    if (r.status === 'inserted') {
      const restart = r.target.requiresRestart ? ' (restart the VS Code server to apply)' : '';
      lines.push(`isesh: VS Code tabs now show session names — set terminal.integrated.tabs.title="\${sequence}" in ${r.path}${restart}`);
    } else if (r.status === 'kept-user-value') {
      lines.push(
        `isesh: VS Code terminal.integrated.tabs.title is ${JSON.stringify(r.before)} (left as is); set it to "\${sequence}" to show session names in tabs (${r.path})`,
      );
    } else if (r.status === 'error') {
      lines.push(`isesh: warning: could not update VS Code settings (${r.path}): ${r.error ?? 'unknown error'}`);
    }
    // 'unchanged' → silent
  }
  if (result.detection.inVSCode && result.detection.targets.length === 0 && result.detection.notes.length > 0) {
    lines.push(`isesh: VS Code tab title not configured: ${result.detection.notes.join('; ')}`);
  }
  return lines;
}

export interface MaybeEnsureOptions {
  env?: NodeJS.ProcessEnv;
  ensure?: Ensure;
  log?: (line: string) => void;
  timeoutMs?: number;
}

/** Best-effort, bounded, never throws. Returns the lines it printed. */
export async function maybeEnsureVSCodeTabTitle(opts: MaybeEnsureOptions = {}): Promise<string[]> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((l: string) => process.stderr.write(l + '\n'));
  if (env.TERM_PROGRAM !== 'vscode' || env.ISESH_NO_VSCODE_CONFIG === '1') return [];
  let lines: string[];
  try {
    const ensure = opts.ensure ?? defaultEnsure;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      lines = formatTabTitleNotices(await Promise.race([ensure(), timeout]));
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    lines = [`isesh: warning: VS Code tab-title setup skipped: ${err instanceof Error ? err.message : String(err)}`];
  }
  for (const l of lines) {
    try {
      log(l);
    } catch {
      /* ignore */
    }
  }
  return lines;
}
