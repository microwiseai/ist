/**
 * AuthProvider implementations — transport credentials for the UPLOAD path only.
 *
 * ★ Consumer contract (ADR 0001, "오너 전용 하드코딩 3종" #3): no owner issuer /
 * server is baked in. Each provider decides its own scheme; the token SOURCE is
 * injected (literal, callback, or env var). Access-tier authority stays the
 * server SSOT (license-mgr) — these carry credentials, never access decisions.
 *
 * ★ Preflight isolation: the anonymous preflight gate uses {@link PreflightRegistryPort}
 * and is NEVER handed an AuthProvider (see core `publishRelease`/`preflight`). So
 * even {@link BearerTokenAuth}/{@link EnvTokenAuth} cannot leak credentials into
 * the token-less first-user probe — the public, no-token path cannot regress.
 * {@link AnonymousAuth} exists to make "no credentials" an explicit, injectable
 * choice for the upload path too.
 */
import type { AuthProvider, AuthTarget } from '../auth.js';

/**
 * The public, token-less provider: always returns `{}` (no headers). Use this
 * to publish to a genuinely public registry — it makes "anonymous" an explicit
 * decision rather than an accident.
 */
export class AnonymousAuth implements AuthProvider {
  headersFor(_target: AuthTarget): Record<string, string> {
    return {};
  }
}

/** A token source: a literal string, or a (possibly async) callback. */
export type TokenSource =
  | string
  | ((target: AuthTarget) => string | Promise<string>);

/** Options shared by token-bearing providers. */
export interface BearerAuthOptions {
  /** the auth scheme keyword; default "Bearer". */
  scheme?: string;
  /** the header name to set; default "Authorization". */
  header?: string;
}

/**
 * Bearer-style provider with an INJECTED token source (string or callback). The
 * callback form lets the caller resolve a token per-target (or refresh it)
 * without this class knowing any issuer.
 */
export class BearerTokenAuth implements AuthProvider {
  private readonly source: TokenSource;
  private readonly scheme: string;
  private readonly header: string;

  constructor(source: TokenSource, opts: BearerAuthOptions = {}) {
    this.source = source;
    this.scheme = opts.scheme ?? 'Bearer';
    this.header = opts.header ?? 'Authorization';
  }

  async headersFor(target: AuthTarget): Promise<Record<string, string>> {
    const token = typeof this.source === 'function' ? await this.source(target) : this.source;
    if (!token) {
      throw new Error(
        `BearerTokenAuth: the injected token source produced an empty token for the upload ` +
          `target (group=${target.group ?? '∅'}, url=${target.url ?? '∅'}). Refusing to send an ` +
          `empty credential.`,
      );
    }
    return { [this.header]: `${this.scheme} ${token}` };
  }
}

/** Options for {@link EnvTokenAuth}. */
export interface EnvAuthOptions extends BearerAuthOptions {
  /**
   * environment source; defaults to `process.env`. Injectable so tests need not
   * mutate the real environment.
   */
  env?: Record<string, string | undefined>;
}

/**
 * Reads the upload token from an environment variable (name injected — no fixed
 * owner variable). Fail-loud when unset: an unset token on the UPLOAD path is a
 * misconfiguration, not a silent fallback to anonymous (that would be a
 * surprising credential downgrade).
 */
export class EnvTokenAuth implements AuthProvider {
  private readonly varName: string;
  private readonly scheme: string;
  private readonly header: string;
  private readonly env: Record<string, string | undefined>;

  constructor(varName: string, opts: EnvAuthOptions = {}) {
    this.varName = varName;
    this.scheme = opts.scheme ?? 'Bearer';
    this.header = opts.header ?? 'Authorization';
    this.env = opts.env ?? process.env;
  }

  headersFor(_target: AuthTarget): Record<string, string> {
    const token = this.env[this.varName];
    if (!token) {
      throw new Error(
        `EnvTokenAuth: environment variable "${this.varName}" is unset/empty. The upload path ` +
          `requires a credential; set it, or inject AnonymousAuth to publish anonymously on ` +
          `purpose. (This provider is never used by the anonymous preflight gate.)`,
      );
    }
    return { [this.header]: `${this.scheme} ${token}` };
  }
}
