/**
 * PipInstallAdapter — real `pip install` I/O via `node:child_process` (no shell).
 *
 * ★ Isomorphic with the git/generic adapters: THIN, I/O only. It does NOT decide
 * credential policy or url source — that is the routing-matrix SSOT
 * ({@link ../routing-matrix#resolveInstallDirective}). The caller uses the
 * matrix to derive the concrete `indexUrl`/`extraIndexUrls` (embedding an
 * entitlement/GitLab token when the directive says so, or leaving them
 * token-less for public/proxy-public), then hands them here to execute.
 *
 * ★ author-parameterized (ADR 0001): the pip executable, cwd, env, and index
 * urls are ALL injected — no bundled python path, no bundled index/proxy url.
 *
 * ★ Network gate: real `pip install` reaches the network. Tests inject
 * {@link PipAdapterOptions.spawnImpl} (a fake) so NO real pip / network runs in
 * CI. A real install is opt-in only (DISTKIT_E2E=1 in the adapter test).
 *
 * ★ ecosystem = pypi (routing matrix rows #2/#4/#6/#8). This adapter covers the
 * INSTALL side only.
 *
 * TODO(gitlab-pypi publish): the PUBLISH side (twine → GitLab PyPI index, i.e.
 * producing a pypi-format artifact and uploading it to a GitLab PyPI registry)
 * is OUT OF SCOPE here and NOT implemented. When added, it is a real mutation and
 * MUST sit behind the ReleaseMode publish gate (allowPublish=false by default),
 * exactly like the generic `putGeneric` upload.
 */
import { spawnSync } from 'node:child_process';

/** A single pip install request (thin — urls are pre-composed by the caller). */
export interface PipInstallRequest {
  /**
   * the requirement to install, e.g. `"requests==2.31.0"` (PEP 508 / exact pin).
   * Exact pins are the norm (the closure is resolved before install).
   */
  requirement: string;
  /**
   * primary index url (`--index-url`). Omit to use pip's configured default
   * (public PyPI). For a proxy/gitlab index, the caller composes it (with creds
   * embedded per the routing matrix directive) and passes it here.
   */
  indexUrl?: string;
  /** additional index urls (`--extra-index-url`), e.g. a GitLab PyPI index. */
  extraIndexUrls?: readonly string[];
  /** install into this dir (`--target`) instead of the active environment. */
  targetDir?: string;
  /**
   * extra raw pip args, injected verbatim AFTER the composed ones (e.g.
   * `--no-deps`, `--require-hashes`, `--only-binary=:all:`). No shell — each is a
   * separate argv element.
   */
  extraArgs?: readonly string[];
}

/** Options for {@link PipInstallAdapter}. */
export interface PipAdapterOptions {
  /**
   * the pip invocation as an argv prefix; default `['python3', '-m', 'pip']`
   * (robust across venvs). Injected — no bundled interpreter path.
   */
  pipCommand?: readonly string[];
  /** working directory for the install. */
  cwd?: string;
  /** environment for the child (e.g. PIP_* vars); default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** injectable spawn (for tests / non-real environments); default `spawnSync`. */
  spawnImpl?: typeof spawnSync;
}

/** A `pip install` invocation failed (non-zero exit or spawn error). */
export class PipInstallError extends Error {
  readonly code = 'PIP_INSTALL_FAILED' as const;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(args: readonly string[], exitCode: number | null, stderr: string) {
    super(`pip install failed (exit ${exitCode ?? 'null'}): ${stderr.trim()}`);
    this.name = 'PipInstallError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    Object.setPrototypeOf(this, PipInstallError.prototype);
  }
}

/** Redact `user:token@` credentials from a url before it reaches logs/errors. */
export function redactUrlCredentials(arg: string): string {
  // Replace an embedded `scheme://user:pass@` with `scheme://***@`.
  return arg.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1***@');
}

export class PipInstallAdapter {
  private readonly pipCommand: readonly string[];
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnImpl: typeof spawnSync;

  constructor(opts: PipAdapterOptions = {}) {
    this.pipCommand = opts.pipCommand ?? ['python3', '-m', 'pip'];
    if (this.pipCommand.length === 0) {
      throw new Error('PipInstallAdapter: pipCommand must be a non-empty argv prefix.');
    }
    this.cwd = opts.cwd;
    this.env = opts.env ?? process.env;
    this.spawnImpl = opts.spawnImpl ?? spawnSync;
  }

  /** Build the full argv (command + args) for a request. Public for testability. */
  buildArgs(req: PipInstallRequest): { command: string; args: string[] } {
    const [command, ...base] = this.pipCommand;
    const args: string[] = [...base, 'install', req.requirement];
    if (req.indexUrl) args.push('--index-url', req.indexUrl);
    for (const extra of req.extraIndexUrls ?? []) args.push('--extra-index-url', extra);
    if (req.targetDir) args.push('--target', req.targetDir);
    if (req.extraArgs) args.push(...req.extraArgs);
    return { command, args };
  }

  /** Run `pip install` for one requirement; throw {@link PipInstallError} on failure. */
  install(req: PipInstallRequest): void {
    const { command, args } = this.buildArgs(req);
    const r = this.spawnImpl(command, args, { cwd: this.cwd, env: this.env, encoding: 'utf8' });
    // Redacted argv for any surfaced diagnostics (credentials must not leak).
    const safeArgs = [command, ...args].map(redactUrlCredentials);
    if (r.error) {
      throw new PipInstallError(safeArgs, null, String(r.error.message ?? r.error));
    }
    if (r.status !== 0) {
      throw new PipInstallError(safeArgs, r.status, r.stderr ?? '');
    }
  }
}
