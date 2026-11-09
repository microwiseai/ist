/**
 * PreflightRegistryPort adapter — ANONYMOUS (token-less) existence probe.
 *
 * ★ CONTRACT (skit-mgr/license-mgr CONVERGED, 2026-08-08): reads/preflight go
 * through the anonymous proxy with HEAD-first semantics — public-exists ⇒ 200,
 * private-unauthorized ⇒ 401, absent ⇒ 404 (`preflightClosure` maps 401 =
 * exists-forbidden, 404 = not-found). This adapter embeds NO base URL and NO
 * semantic mapping — it takes an injected `probeUrl(target)` builder, issues a
 * single token-less request, and returns the RAW status. All 401/404/prerelease/
 * range interpretation lives in core's `preflightClosure`, so this seam stays a
 * dumb, credential-free transport. The proxy base URL is the caller's config.
 *
 * ★ Anonymous by construction: this adapter has NO AuthProvider field and adds
 * NO auth header. It structurally CANNOT authenticate — reproducing the first,
 * token-less user. (See auth.ts "Preflight isolation".)
 */
import type { PreflightRegistryPort, ProbeResult, ProbeTarget } from '../ports.js';

/** Injected: turn a probe target into the concrete URL to GET. */
export type ProbeUrlBuilder = (target: ProbeTarget) => string;

/** Options for the fetch-based preflight adapter. */
export interface FetchPreflightOptions {
  /**
   * Build the probe URL from a target. REQUIRED — no bundled proxy/base URL.
   * The canonical URL derivation is the caller's config; the 200/401/404
   * semantics are the proxy's contract (interpreted by core `preflightClosure`).
   */
  probeUrl: ProbeUrlBuilder;
  /** HTTP method; default "HEAD" (existence check without a body). */
  method?: 'HEAD' | 'GET';
  /** injectable fetch (for tests / non-global environments); default `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * Fetch-based anonymous preflight. Returns only the status; all interpretation
 * is core's. Never attaches credentials.
 */
export class FetchPreflightRegistryAdapter implements PreflightRegistryPort {
  private readonly probeUrl: ProbeUrlBuilder;
  private readonly method: 'HEAD' | 'GET';
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FetchPreflightOptions) {
    this.probeUrl = opts.probeUrl;
    this.method = opts.method ?? 'HEAD';
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async probe(target: ProbeTarget): Promise<ProbeResult> {
    const url = this.probeUrl(target);
    // Token-less by construction — NO Authorization header is ever added here.
    const res = await this.fetchImpl(url, { method: this.method });
    return { status: res.status };
  }
}
