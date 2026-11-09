import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatTabTitleNotices, maybeEnsureVSCodeTabTitle } from './vscode-tab-title';

const target = { kind: 'desktop-user', scope: 'User', variant: 'code', path: '/x/settings.json', requiresRestart: false } as const;
const detection = { inVSCode: true, host: 'desktop', variant: 'code', targets: [target], notes: [], signals: [] } as any;
const result = (status: string, extra: object = {}) =>
  ({ detection, results: [{ status, path: target.path, before: undefined, after: undefined, ok: status !== 'error', target, ...extra }] }) as any;

describe('formatTabTitleNotices', () => {
  it('inserted → one line with path', () => {
    const l = formatTabTitleNotices(result('inserted'));
    expect(l).toHaveLength(1);
    expect(l[0]).toContain('${sequence}');
    expect(l[0]).toContain('/x/settings.json');
  });
  it('unchanged → silent', () => {
    expect(formatTabTitleNotices(result('unchanged'))).toEqual([]);
  });
  it('kept-user-value → one notice, mentions value', () => {
    const l = formatTabTitleNotices(result('kept-user-value', { before: '${process}' }));
    expect(l).toHaveLength(1);
    expect(l[0]).toContain('"${process}"');
    expect(l[0]).toContain('left as is');
  });
  it('error → warning', () => {
    expect(formatTabTitleNotices(result('error', { error: 'EACCES' }))[0]).toMatch(/warning.*EACCES/);
  });
  it('requiresRestart → restart hint', () => {
    const r = result('inserted');
    r.results[0].target = { ...target, requiresRestart: true };
    expect(formatTabTitleNotices(r)[0]).toMatch(/restart/);
  });
  it('in VS Code but no target → note line', () => {
    const r = { detection: { ...detection, targets: [], notes: ['serve-web data dir unknown'] }, results: [] } as any;
    expect(formatTabTitleNotices(r)[0]).toMatch(/serve-web data dir unknown/);
  });
});

describe('maybeEnsureVSCodeTabTitle', () => {
  it('outside VS Code: does not call ensure', async () => {
    const ensure = vi.fn();
    expect(await maybeEnsureVSCodeTabTitle({ env: { TERM_PROGRAM: 'tmux' }, ensure, log: () => {} })).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
  });
  it('opt-out env', async () => {
    const ensure = vi.fn();
    await maybeEnsureVSCodeTabTitle({ env: { TERM_PROGRAM: 'vscode', ISESH_NO_VSCODE_CONFIG: '1' }, ensure, log: () => {} });
    expect(ensure).not.toHaveBeenCalled();
  });
  it('never throws when ensure rejects', async () => {
    const log = vi.fn();
    const lines = await maybeEnsureVSCodeTabTitle({ env: { TERM_PROGRAM: 'vscode' }, ensure: () => Promise.reject(new Error('boom')), log });
    expect(lines[0]).toMatch(/warning.*boom/);
    expect(log).toHaveBeenCalledTimes(1);
  });
  it('times out instead of blocking start', async () => {
    const lines = await maybeEnsureVSCodeTabTitle({
      env: { TERM_PROGRAM: 'vscode' },
      ensure: () => new Promise(() => {}),
      log: () => {},
      timeoutMs: 20,
    });
    expect(lines[0]).toMatch(/timed out/);
  });
  it('real library end-to-end (temp HOME, linux desktop path)', async () => {
    if (process.platform !== 'linux') return;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-cli-vscode-'));
    try {
      const { ensureTerminalTabTitleForCurrentVSCode } = await import('@ist/vscode-config');
      const env = { TERM_PROGRAM: 'vscode' };
      const ensure = () => ensureTerminalTabTitleForCurrentVSCode({ env, platform: 'linux', home });
      const first = await maybeEnsureVSCodeTabTitle({ env, ensure, log: () => {} });
      expect(first).toHaveLength(1);
      const p = path.join(home, '.config', 'Code', 'User', 'settings.json');
      expect(JSON.parse(fs.readFileSync(p, 'utf8'))['terminal.integrated.tabs.title']).toBe('${sequence}');
      expect(await maybeEnsureVSCodeTabTitle({ env, ensure, log: () => {} })).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
