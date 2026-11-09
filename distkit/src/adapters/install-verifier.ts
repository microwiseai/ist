/**
 * InstallVerifierPort adapter (ADR 0006) — wraps the glpkg verification engine
 * (`@glpkg/verify.verifyInstallClosure`) into the core {@link InstallVerifierPort}.
 *
 * ★ Zero-dep boundary (adapters/index.ts + adapters-import-boundary.test.ts):
 * neither core NOR this adapter may import a third-party runtime package — the
 * boundary test asserts adapter imports are only relative (`.`) or `node:`. So
 * the engine is supplied by INJECTION: the ASSEMBLY / caller imports
 * `@glpkg/verify` and passes its `verifyInstallClosure` function in here. The
 * concrete dependency therefore lives at the wiring layer, and distkit's
 * esbuild-inlined bundle stays dependency-free — while the port is still
 * satisfied by calling `@glpkg/verify.verifyInstallClosure` at run time.
 *
 * ★ Access-agnostic seam: the engine returns RAW per-member probes only. The
 * PASS/BLOCK + access-tier judgement stays in core's `publishRelease`
 * (ADR 0006 §C-4a) — this adapter is a pure pass-through.
 */
import type {
  InstallVerifierPort,
  VerifyInstallClosureRequest,
  VerifyInstallClosureResult,
} from '../ports.js';

/**
 * The FROZEN `@glpkg/verify.verifyInstallClosure` entrypoint shape. It is
 * structurally identical to this signature, so the real export is assignable to
 * a {@link VerifyInstallClosureFn} without importing the package into core.
 */
export type VerifyInstallClosureFn = (
  req: VerifyInstallClosureRequest,
) => Promise<VerifyInstallClosureResult>;

/**
 * Wrap the injected glpkg engine function into an {@link InstallVerifierPort}.
 *
 * @example
 *   // At the assembly / wiring layer (NOT in core): import the glpkg engine
 *   // (verifyInstallClosure) and this factory from the adapters entry, then:
 *   const installVerifier = createInstallVerifierPort(verifyInstallClosure);
 *   await publishRelease(input, { ...ports, installVerifier });
 */
export function createInstallVerifierPort(
  verifyInstallClosure: VerifyInstallClosureFn,
): InstallVerifierPort {
  return {
    verify: (req) => verifyInstallClosure(req),
  };
}
