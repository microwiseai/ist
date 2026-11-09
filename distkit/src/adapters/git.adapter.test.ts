/**
 * Git adapter: real git in a tmpdir, file:// bare remote push, and the M1 tag
 * idempotency contract (absent → create / same commit → skip / different → throw).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitPortAdapter, GitTagConflictError } from './git.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Create a work repo (with one initial commit) + a bare remote; return paths. */
function makeRepo(): { work: string; bare: string } {
  const root = mkdtempSync(join(tmpdir(), 'distkit-git-'));
  dirs.push(root);
  const work = join(root, 'work');
  const bare = join(root, 'bare.git');
  spawnSync('mkdir', ['-p', work]);
  git(work, ['init', '-q', '-b', 'main']);
  git(work, ['config', 'user.email', 'test@example.com']);
  git(work, ['config', 'user.name', 'Test']);
  writeFileSync(join(work, 'manifest.json'), '{\n  "version": "0.1.0"\n}\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'init']);
  git(work, ['init', '-q', '--bare', bare]);
  git(work, ['remote', 'add', 'origin', `file://${bare}`]);
  return { work, bare };
}

describe('GitPortAdapter.commit', () => {
  it('stages + commits, and SKIPS a clean tree ("nothing to commit")', () => {
    const { work } = makeRepo();
    const adapter = new GitPortAdapter({ cwd: work });
    writeFileSync(join(work, 'manifest.json'), '{\n  "version": "0.1.1"\n}\n');

    adapter.commit({ message: 'release: pkg@0.1.1', files: ['manifest.json'] });
    expect(git(work, ['log', '-1', '--pretty=%s'])).toBe('release: pkg@0.1.1');

    const head = git(work, ['rev-parse', 'HEAD']);
    // Nothing changed → idempotent skip, no new commit, no throw.
    expect(() => adapter.commit({ message: 'noop', files: ['manifest.json'] })).not.toThrow();
    expect(git(work, ['rev-parse', 'HEAD'])).toBe(head);
  });
});

describe('GitPortAdapter.tag (M1 idempotency, 3 branches)', () => {
  it('(1) absent → creates the tag', () => {
    const { work } = makeRepo();
    const adapter = new GitPortAdapter({ cwd: work });
    adapter.tag({ name: 'v0.1.0', message: 'release' });
    expect(git(work, ['rev-parse', 'v0.1.0^{commit}'])).toBe(git(work, ['rev-parse', 'HEAD']));
  });

  it('(2) present + same commit → SKIP (idempotent, no throw)', () => {
    const { work } = makeRepo();
    const adapter = new GitPortAdapter({ cwd: work });
    adapter.tag({ name: 'v0.1.0', message: 'release' });
    const before = git(work, ['rev-parse', 'v0.1.0^{commit}']);
    expect(() => adapter.tag({ name: 'v0.1.0', message: 'release' })).not.toThrow();
    expect(git(work, ['rev-parse', 'v0.1.0^{commit}'])).toBe(before);
  });

  it('(3) present + different commit → THROW GitTagConflictError', () => {
    const { work } = makeRepo();
    const adapter = new GitPortAdapter({ cwd: work });
    adapter.tag({ name: 'v0.1.0', message: 'release' });

    // Advance HEAD so the existing tag now points at a different commit.
    writeFileSync(join(work, 'f.txt'), 'x');
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', 'second']);

    expect(() => adapter.tag({ name: 'v0.1.0', message: 'release' })).toThrow(GitTagConflictError);
  });
});

describe('GitPortAdapter.push', () => {
  it('pushes branch + tag refs to the file:// bare remote', () => {
    const { work, bare } = makeRepo();
    const adapter = new GitPortAdapter({ cwd: work });
    adapter.tag({ name: 'v0.1.0', message: 'release' });
    adapter.push(['main', 'refs/tags/v0.1.0']);

    // The bare remote now has the branch + the tag.
    expect(git(bare, ['rev-parse', 'main'])).toBe(git(work, ['rev-parse', 'HEAD']));
    expect(git(bare, ['rev-parse', 'v0.1.0^{commit}'])).toBe(git(work, ['rev-parse', 'HEAD']));
  });
});
