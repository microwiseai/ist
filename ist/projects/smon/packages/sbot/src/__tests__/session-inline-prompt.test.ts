import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  utimesSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Mock the side-effecting collaborators so decide() never spawns/sleeps for real.
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => false), // force the isesh-start path
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { spawnSync } from 'child_process';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { capturePane } from '../tmux.js';
import { send as sendMessage } from '@ist/basic-messenger';
import {
  SessionStrategy,
  __setProfilesDir,
  __resetStaleSweep,
  buildInlineProfileContent,
  deriveInlineProfileName,
  writeInlineProfile,
  removeInlineProfile,
  cleanupStaleInlineProfiles,
  STALE_PROFILE_MAX_AGE_MS,
  INLINE_PROTOCOL_FOOTER,
} from '../strategies/session.js';

const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;
const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = sendMessage as unknown as ReturnType<typeof vi.fn>;

let tmp: string;
// Test folders are kept (no deletion in tests — owner rule): one parent per file, logged once.
const keepRoot = mkdtempSync(join(tmpdir(), 'sbot-inline-prompt-'));
afterAll(() => console.log(`[session-inline-prompt] test folders left at ${keepRoot}`));

beforeEach(() => {
  vi.clearAllMocks();
  __resetStaleSweep();
  tmp = mkdtempSync(join(keepRoot, 'profiles-'));
  __setProfilesDir(tmp);
});

afterEach(() => {
  __setProfilesDir(undefined);
});

describe('WS3 inline profile content builder', () => {
  it('emits the required frontmatter + body + protocol footer', () => {
    const name = 'sbot-tmp-example-abc';
    const body = 'You are a strict approver. Reject anything touching prod.';
    const content = buildInlineProfileContent(name, body);

    expect(content).toContain(`name: ${name}`);
    expect(content).not.toMatch(/^(profile-inherits|extends):/m);
    // 2.6.3 judgment-only: no bypass, no tools; dontAsk refuses tools without a prompt.
    expect(content).toContain('permissionMode: dontAsk');
    expect(content).toContain('detect: false');
    expect(content).not.toMatch(/bypassPermissions/);
    expect(content).not.toMatch(/allowedTools/);
    expect(content).not.toMatch(/^\s*-\s*Bash\b/m);
    // Body is present.
    expect(content).toContain(body);
    // Protocol is guaranteed regardless of what the user wrote.
    expect(content).toContain('[SBOT_DECISION] <nonce>');
    expect(content).toContain('[SBOT_REASON]');
    expect(content).toContain('[SBOT_REQ]');
    expect(content).toContain(INLINE_PROTOCOL_FOOTER.trim());
  });
});

describe('WS3 deriveInlineProfileName', () => {
  it('is deterministic, prefixed, and filesystem-safe', () => {
    const a = deriveInlineProfileName('Be strict about prod.');
    const b = deriveInlineProfileName('Be strict about prod.');
    expect(a).toBe(b); // deterministic
    expect(a.startsWith('sbot-tmp-')).toBe(true);
    expect(a).toMatch(/^[a-z0-9-]+$/); // safe filename
  });

  it('produces different names for different bodies', () => {
    expect(deriveInlineProfileName('policy one')).not.toBe(
      deriveInlineProfileName('policy two')
    );
  });
});

describe('WS3 writeInlineProfile / removeInlineProfile (real FS)', () => {
  it('writes then removes a temp profile file', () => {
    const { profileName, filePath } = writeInlineProfile(tmp, 'Approve only reads.');
    expect(filePath).toBe(join(tmp, `${profileName}.md`));
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf-8')).toContain('Approve only reads.');

    removeInlineProfile(filePath);
    expect(existsSync(filePath)).toBe(false);
    // Idempotent / never throws on a missing file.
    expect(() => removeInlineProfile(filePath)).not.toThrow();
  });
});

describe('WS3 SessionStrategy customPromptText wiring', () => {
  it('passes the generated temp profile name to `isesh start -p` and cleans it up', async () => {
    const body = 'Only approve npm and git; escalate everything else.';
    const expectedName = deriveInlineProfileName(body);

    const s = new SessionStrategy({
      workspace: '/ws',
      timeout: 2000,
      pollInterval: 10,
      customPromptText: body,
    });
    vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);

    // Echo a valid decision carrying the request nonce so decide() resolves.
    sendMock.mockImplementation(async (_session: string, message: string) => {
      const m = message.match(/\[SBOT_REQ\]\s+(\S+)/);
      const nonce = m ? m[1] : '';
      paneMock.mockResolvedValue(`[SBOT_DECISION] ${nonce} approve\n[SBOT_REASON] ok`);
      return { success: true };
    });

    const result = await s.decide({
      targetSession: 'ist--worker',
      content: 'ctx',
      request: { type: 'bash', target: 'npm test' } as any,
    });
    expect(result.decision).toBe('approve');

    // The temp profile was created under the overridden profiles dir.
    const tempPath = join(tmp, `${expectedName}.md`);

    // `isesh start` was invoked with `-p <expectedName>`.
    const startCall = spawnMock.mock.calls.find(
      (c) => c[0] === 'isesh' && Array.isArray(c[1]) && c[1][0] === 'start'
    );
    expect(startCall).toBeTruthy();
    const args = startCall![1] as string[];
    const pIdx = args.indexOf('-p');
    expect(pIdx).toBeGreaterThanOrEqual(0);
    expect(args[pIdx + 1]).toBe(expectedName);

    // cleanup() removes the temp profile file.
    expect(existsSync(tempPath)).toBe(true);
    s.cleanup('ist--worker');
    expect(existsSync(tempPath)).toBe(false);
  });

  it('2.6.3 lockdown: judge launch carries no bypass / Bash, and judging still works (fake LLM)', async () => {
    const body = 'Judge only. Approve read-only commands.';
    const s = new SessionStrategy({ workspace: '/ws', timeout: 2000, pollInterval: 10, customPromptText: body });
    vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
    // Fake LLM: the judge pane answers with text only (no tool use).
    sendMock.mockImplementation(async (_session: string, message: string) => {
      const nonce = message.match(/\[SBOT_REQ\]\s+(\S+)/)?.[1] ?? '';
      paneMock.mockResolvedValue(`[SBOT_DECISION] ${nonce} reject\n[SBOT_REASON] writes outside workspace`);
      return { success: true };
    });

    const result = await s.decide({
      targetSession: 'ist--worker',
      content: 'ctx',
      request: { type: 'bash', target: 'rm -rf /tmp/x' } as any,
    });
    expect(result.decision).toBe('reject');

    const startCall = spawnMock.mock.calls.find((c) => c[0] === 'isesh' && c[1][0] === 'start')!;
    const argv = (startCall[1] as string[]).join(' ');
    expect(argv).not.toMatch(/bypass|dangerously|skip-permissions|allowed-tools|Bash/i);
    // …and the profile those args point at grants neither.
    const profile = readFileSync(join(tmp, `${deriveInlineProfileName(body)}.md`), 'utf-8');
    const front = profile.split('\n---')[0];
    expect(front).not.toMatch(/bypassPermissions|allowedTools|Bash/);
    expect(front).toMatch(/permissionMode: dontAsk/);
    s.cleanup('ist--worker');
  });

  it('leaves the legacy `profile` path untouched (no temp file) when no inline prompt', async () => {
    const s = new SessionStrategy({ workspace: '/ws', profile: 'sbot' });
    const name = (s as any).resolveProfileName();
    expect(name).toBe('sbot');
    // No temp profile written for the legacy path.
    expect((s as any).tempProfilePath).toBeUndefined();
  });
});

describe('WS3 customProfileFile resolution (Medium #3)', () => {
  let outside: string;

  beforeEach(() => {
    // A dir that is NOT the profiles dir, for the copy branch.
    outside = mkdtempSync(join(keepRoot, 'src-'));
  });

  it('(a) uses a profile already in the profiles dir by name (no temp/cleanup)', () => {
    // `tmp` IS the profiles dir (set in the outer beforeEach).
    const filePath = join(tmp, 'my-approver.md');
    writeFileSync(filePath, '---\nname: my-approver\n---\n[SBOT_DECISION]\n', 'utf-8');

    const s = new SessionStrategy({ workspace: '/ws', customProfileFile: filePath });
    const name = (s as any).resolveProfileName();

    expect(name).toBe('my-approver');
    expect((s as any).tempProfilePath).toBeUndefined(); // used by name, nothing to clean
  });

  it('(b) copies a profile from outside the profiles dir into a temp profile', () => {
    const src = join(outside, 'external.md');
    // Already carries the protocol, so it must be copied verbatim.
    const raw = '---\nname: external\n---\nBe strict.\n[SBOT_DECISION] <nonce> approve\n';
    writeFileSync(src, raw, 'utf-8');

    const s = new SessionStrategy({ workspace: '/ws', customProfileFile: src });
    const name = (s as any).resolveProfileName();
    const tempPath = (s as any).tempProfilePath as string;

    expect(name.startsWith('sbot-tmp-')).toBe(true);
    expect(tempPath).toBe(join(tmp, `${name}.md`));
    expect(existsSync(tempPath)).toBe(true);
    // Protocol already present → content copied verbatim (no double-append).
    expect(readFileSync(tempPath, 'utf-8')).toBe(raw);
  });

  it('(c) auto-attaches the response protocol when the source lacks it', () => {
    const src = join(outside, 'no-protocol.md');
    const raw = '---\nname: no-protocol\n---\nJust approve reads.\n';
    writeFileSync(src, raw, 'utf-8'); // NO [SBOT_DECISION] anywhere

    const s = new SessionStrategy({ workspace: '/ws', customProfileFile: src });
    (s as any).resolveProfileName();
    const tempPath = (s as any).tempProfilePath as string;
    const content = readFileSync(tempPath, 'utf-8');

    expect(content).toContain('Just approve reads.');
    expect(content).toContain(INLINE_PROTOCOL_FOOTER.trim());
    expect(content).toContain('[SBOT_DECISION] <nonce>');
  });

  it('(d) gracefully falls back (no re-throw, cached) when the file is missing/unreadable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing = join(outside, 'does-not-exist.md');

    const s = new SessionStrategy({
      workspace: '/ws',
      profile: 'sbot',
      customProfileFile: missing,
    });

    // First call must NOT throw and must fall back to the named profile.
    let name: string;
    expect(() => {
      name = (s as any).resolveProfileName();
    }).not.toThrow();
    expect(name!).toBe('sbot');
    expect((s as any).tempProfilePath).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1); // warned once

    // Second call is served from cache — no retry, no additional warning.
    const again = (s as any).resolveProfileName();
    expect(again).toBe('sbot');
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockRestore();
  });
});

describe('WS3 stale temp-profile sweep (Medium #4)', () => {
  it('removes only stale sbot-tmp-*.md and leaves fresh/other files', () => {
    // Fresh temp profile (just written) — must survive.
    const { filePath: fresh } = writeInlineProfile(tmp, 'fresh policy');
    // Stale temp profile — backdate its mtime well past the threshold.
    const { filePath: stale } = writeInlineProfile(tmp, 'stale policy');
    const old = (Date.now() - STALE_PROFILE_MAX_AGE_MS - 60_000) / 1000;
    utimesSync(stale, old, old);
    // A non-temp profile that happens to be old — must NOT be touched.
    const other = join(tmp, 'sbot.md');
    writeFileSync(other, 'keep me', 'utf-8');
    utimesSync(other, old, old);

    const removed = cleanupStaleInlineProfiles(tmp);

    expect(removed).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('never throws on a missing profiles dir', () => {
    expect(cleanupStaleInlineProfiles(join(tmp, 'nope'))).toBe(0);
  });

  it('is invoked at most once per profiles dir per process (guarded)', () => {
    // A stale temp file present before any SessionStrategy is constructed.
    const { filePath: stale } = writeInlineProfile(tmp, 'orphaned by crash');
    const old = (Date.now() - STALE_PROFILE_MAX_AGE_MS - 60_000) / 1000;
    utimesSync(stale, old, old);

    // Constructing the strategy triggers the one-time sweep for this dir.
    new SessionStrategy({ workspace: '/ws' });
    expect(existsSync(stale)).toBe(false);

    // A second stale file + second construction: guard suppresses the re-sweep.
    const { filePath: stale2 } = writeInlineProfile(tmp, 'another orphan');
    utimesSync(stale2, old, old);
    new SessionStrategy({ workspace: '/ws' });
    expect(existsSync(stale2)).toBe(true); // not swept again this process
  });
});

describe('Low: INLINE_PROTOCOL_FOOTER verb grammar matches formatRequest', () => {
  it('advertises the full rich grammar and marks the request as authoritative', () => {
    for (const verb of [
      'approve',
      'reject',
      'escalate',
      'abstain',
      'select N',
      'multiSelect a,b',
      'text MSG',
      'selectThenText N',
    ]) {
      expect(INLINE_PROTOCOL_FOOTER).toContain(verb);
    }
    expect(INLINE_PROTOCOL_FOOTER).toContain('AUTHORITATIVE');
  });
});
