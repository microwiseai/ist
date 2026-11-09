/**
 * @ist/loggable-core contract — the real (unmocked) package, exercised exactly the way sesh calls it:
 *   - cli.ts `profile list/show/create/delete` → new FileSystemRegistry() + list/load/save/deleteProfile
 *   - passthrough.ts `logs`                    → createRegistryFromWorkspace() + LoggableSession.showLogs
 * Runs under the per-file temp HOME (test/home.setup.ts), so the default registry is <tmpHOME>/.ist.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { FileSystemRegistry, LoggableSession, createRegistryFromWorkspace, type Profile } from '@ist/loggable-core';

vi.mock('@ist/sesh-session', () => ({
  attachSession: vi.fn().mockResolvedValue(0),
  stopSession: vi.fn().mockResolvedValue(0),
  passthrough: vi.fn().mockResolvedValue(0),
}));

import { passthrough } from './passthrough';

const istDir = () => path.join(os.homedir(), '.ist');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loggable-core contract: FileSystemRegistry (profile commands)', () => {
  it('default registry lives under the (temp) HOME', () => {
    expect(os.homedir()).toContain(os.tmpdir());
    expect(new FileSystemRegistry().getAppDir()).toBe(istDir());
  });

  it('create → list → show → delete round-trip, as cli.ts does it', () => {
    const registry = new FileSystemRegistry();
    expect(registry.loadProfile('contract-p')).toBeNull();

    const profile: Profile = { name: 'contract-p', systemPrompt: 'be brief' };
    registry.saveProfile(profile);

    const fresh = new FileSystemRegistry();
    expect(fresh.listProfiles()).toContain('contract-p');
    const loaded = fresh.loadProfile('contract-p');
    expect(loaded?.name).toBe('contract-p');
    expect(loaded?.systemPrompt).toBe('be brief');

    fresh.deleteProfile('contract-p');
    expect(new FileSystemRegistry().loadProfile('contract-p')).toBeNull();
    expect(new FileSystemRegistry().listProfiles()).not.toContain('contract-p');
  });

  it('show fields (permissionMode, allowedTools) survive save/load', () => {
    const registry = new FileSystemRegistry();
    registry.saveProfile({
      name: 'contract-fields',
      systemPrompt: 'x',
      permissionMode: 'acceptEdits',
      allowedTools: ['Read', 'Bash'],
    });
    const loaded = new FileSystemRegistry().loadProfile('contract-fields');
    expect(loaded?.permissionMode).toBe('acceptEdits');
    expect(loaded?.allowedTools).toEqual(['Read', 'Bash']);
    registry.deleteProfile('contract-fields');
  });

  it('pinned build no longer pattern-kills (pkill -f) on session cleanup', () => {
    // The reason for the 0.9.0-beta.7 pin: <=0.9.0-beta.3 ran `pkill -f 'node.*<session>'`.
    const req = createRequire(import.meta.url);
    const distDir = path.dirname(req.resolve('@ist/loggable-core'));
    // Every compiled .js, comments stripped (beta.7 still mentions the removed pkill in comments).
    const jsFiles = (fs.readdirSync(distDir, { recursive: true }) as string[]).filter((f) => f.endsWith('.js'));
    expect(jsFiles).toContain(path.join('registry', 'FileSystemRegistry.js'));
    const offenders = jsFiles.filter((f) => {
      const code = fs
        .readFileSync(path.join(distDir, f), 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      return /pkill/.test(code);
    });
    expect(offenders).toEqual([]);
  });
});

describe('loggable-core contract: logs passthrough', () => {
  it('createRegistryFromWorkspace() with no workspace config → default registry', () => {
    const reg = createRegistryFromWorkspace(os.homedir());
    expect(reg.getLogsDir()).toBe(path.join(istDir(), 'logs'));
  });

  it('LoggableSession.showLogs throws for an unknown session', () => {
    expect(() => LoggableSession.showLogs('no-such-session', new FileSystemRegistry())).toThrow(
      /not found/,
    );
  });

  it('`logs <name>` lists the session log files (real loggable-core)', async () => {
    const logs = path.join(istDir(), 'logs', 'contract-s');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, '2026-10-31_00-00-00.txt'), 'hello');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(os.homedir());
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));

    expect(await passthrough(['logs', 'contract-s'])).toBe(0);
    expect(cwd).toHaveBeenCalled();
    expect(out.join('\n')).toContain('Session: contract-s');
    expect(out.join('\n')).toContain('2026-10-31_00-00-00.txt');
  });

  it('`logs <unknown>` returns 1 with the error message', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(os.homedir());
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await passthrough(['logs', 'missing-s'])).toBe(1);
    expect(err.mock.calls[0]?.join(' ')).toMatch(/not found/);
  });
});
