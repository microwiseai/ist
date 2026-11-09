/**
 * GitPort adapter — real git via `node:child_process` (no shell), `cwd` injected.
 *
 * ★ author-parameterized (ADR 0001): the working directory AND the push remote
 * are injected — no owner repo, remote, or branch is baked in here. Core only
 * calls commit → tag → push in a fixed order; this adapter performs the actual
 * git plumbing.
 *
 * ★ M1 — no-op / tag idempotency contract (QA carry-over from P4):
 *   - commit: if there is nothing to commit ("nothing to commit"), SKIP quietly
 *     (a re-run after a clean tree is idempotent, not an error).
 *   - tag: three branches —
 *       (1) tag absent                         → create it;
 *       (2) tag present, points at HEAD        → SKIP (idempotent re-tag);
 *       (3) tag present, points elsewhere      → THROW {@link GitTagConflictError}
 *           (a moved tag would silently repoint a released version).
 *   - push: performed only when the assembly layer (runRelease) allows it; the
 *     adapter itself just pushes the given refs to the injected remote.
 */
import { spawnSync } from 'node:child_process';
import type { GitCommitPlan, GitPort, GitTagPlan } from '../ports.js';

/** A tag already exists and points at a DIFFERENT commit than the one we'd tag. */
export class GitTagConflictError extends Error {
  readonly code = 'GIT_TAG_CONFLICT' as const;
  readonly tag: string;
  readonly existingCommit: string;
  readonly targetCommit: string;
  constructor(tag: string, existingCommit: string, targetCommit: string) {
    super(
      `git tag conflict: "${tag}" already exists and points at ${existingCommit}, ` +
        `but the current release commit is ${targetCommit}. Published tags are immutable — ` +
        `bump the version instead of moving the tag.`,
    );
    this.name = 'GitTagConflictError';
    this.tag = tag;
    this.existingCommit = existingCommit;
    this.targetCommit = targetCommit;
    Object.setPrototypeOf(this, GitTagConflictError.prototype);
  }
}

/** A git invocation failed (non-zero exit) for a reason we do not tolerate. */
export class GitCommandError extends Error {
  readonly code = 'GIT_COMMAND_FAILED' as const;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(args: readonly string[], exitCode: number | null, stderr: string) {
    super(`git ${args.join(' ')} failed (exit ${exitCode ?? 'null'}): ${stderr.trim()}`);
    this.name = 'GitCommandError';
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    Object.setPrototypeOf(this, GitCommandError.prototype);
  }
}

/** Options for the git adapter. */
export interface GitAdapterOptions {
  /** working directory of the target repository (injected — never assumed). */
  cwd: string;
  /** push remote name or URL; default "origin". Injected, never a bundled repo. */
  remote?: string;
  /** create annotated tags (`-a -m`) when the plan carries a message. Default true. */
  annotatedTags?: boolean;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export class GitPortAdapter implements GitPort {
  private readonly cwd: string;
  private readonly remote: string;
  private readonly annotatedTags: boolean;

  constructor(opts: GitAdapterOptions) {
    this.cwd = opts.cwd;
    this.remote = opts.remote ?? 'origin';
    this.annotatedTags = opts.annotatedTags ?? true;
  }

  /** Run git without a shell; returns the raw result (caller interprets status). */
  private run(args: readonly string[]): RunResult {
    const r = spawnSync('git', args as string[], {
      cwd: this.cwd,
      encoding: 'utf8',
    });
    if (r.error) {
      throw new GitCommandError(args, null, String(r.error.message ?? r.error));
    }
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  /** Run git and throw {@link GitCommandError} on a non-zero exit. */
  private runOrThrow(args: readonly string[]): string {
    const r = this.run(args);
    if (r.status !== 0) throw new GitCommandError(args, r.status, r.stderr);
    return r.stdout;
  }

  commit(plan: GitCommitPlan): void {
    if (plan.files.length > 0) {
      this.runOrThrow(['add', '--', ...plan.files]);
    }
    const r = this.run(['commit', '-m', plan.message]);
    if (r.status === 0) return;

    // M1: "nothing to commit" (clean tree) is an idempotent SKIP, not a failure.
    const out = `${r.stdout}\n${r.stderr}`.toLowerCase();
    if (out.includes('nothing to commit') || out.includes('working tree clean')) {
      return;
    }
    throw new GitCommandError(['commit', '-m', plan.message], r.status, r.stderr);
  }

  tag(plan: GitTagPlan): void {
    const ref = `refs/tags/${plan.name}`;
    // Does the tag already exist?
    const existing = this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (existing.status === 0) {
      // Branch (2)/(3): compare the tag's target to the current HEAD commit.
      const existingCommit = existing.stdout.trim();
      const head = this.runOrThrow(['rev-parse', 'HEAD^{commit}']).trim();
      if (existingCommit === head) return; // (2) idempotent re-tag → SKIP.
      throw new GitTagConflictError(plan.name, existingCommit, head); // (3) conflict.
    }

    // Branch (1): create the tag.
    if (plan.message && this.annotatedTags) {
      this.runOrThrow(['tag', '-a', plan.name, '-m', plan.message]);
    } else {
      this.runOrThrow(['tag', plan.name]);
    }
  }

  push(refs: readonly string[]): void {
    if (refs.length === 0) return;
    this.runOrThrow(['push', this.remote, ...refs]);
  }
}
