import { describe, it, expect, vi } from 'vitest';
import {
  handleSupervisorShutdown,
  type SupervisorCore,
  type SupervisorDeps,
  type ShutdownResult,
} from './supervisor.js';

function makeDeps(result: ShutdownResult | Error, over: Partial<SupervisorDeps> = {}) {
  const core: SupervisorCore = {
    shutdownSupervisor: vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    }),
    dispose: vi.fn(async () => undefined),
  };
  const logs: string[] = [];
  const errors: string[] = [];
  const deps: SupervisorDeps = {
    createCore: vi.fn(async () => core),
    confirm: vi.fn(async () => false),
    isTTY: false,
    log: (m) => logs.push(m),
    error: (m) => errors.push(m),
    ...over,
  };
  return { core, deps, logs, errors };
}

describe('isesh supervisor shutdown', () => {
  it("defaults to scope 'control' and reports the router restart", async () => {
    const { core, deps, logs } = makeDeps({ scope: 'control', running: true });
    expect(await handleSupervisorShutdown({}, deps)).toBe(0);
    expect(core.shutdownSupervisor).toHaveBeenCalledWith({ scope: 'control' });
    expect(logs.join('\n')).toMatch(/control plane restarted/);
    expect(core.dispose).toHaveBeenCalled();
  });

  it('not running → exit 0, nothing done', async () => {
    const { deps, logs } = makeDeps({ scope: 'control', running: false });
    expect(await handleSupervisorShutdown({}, deps)).toBe(0);
    expect(logs.join('\n')).toMatch(/not running/);
  });

  it("scope 'all' without --yes on a non-TTY refuses and never connects", async () => {
    const { deps, errors } = makeDeps({ scope: 'all', running: true });
    expect(await handleSupervisorShutdown({ scope: 'all' }, deps)).toBe(1);
    expect(errors.join('\n')).toMatch(/--yes/);
    expect(deps.createCore).not.toHaveBeenCalled();
  });

  it("scope 'all' on a TTY asks; 'no' aborts", async () => {
    const { deps, logs } = makeDeps({ scope: 'all', running: true }, { isTTY: true });
    expect(await handleSupervisorShutdown({ scope: 'all' }, deps)).toBe(1);
    expect(deps.confirm).toHaveBeenCalled();
    expect(logs).toContain('Aborted.');
    expect(deps.createCore).not.toHaveBeenCalled();
  });

  it("scope 'all' on a TTY asks; 'yes' proceeds", async () => {
    const { core, deps } = makeDeps(
      { scope: 'all', running: true, killed: [] },
      { isTTY: true, confirm: vi.fn(async () => true) }
    );
    expect(await handleSupervisorShutdown({ scope: 'all' }, deps)).toBe(0);
    expect(core.shutdownSupervisor).toHaveBeenCalledWith({ scope: 'all' });
  });

  it("scope 'all' --yes reports killed sessions (own + other namespaces) and passes the timeout", async () => {
    const { core, deps, logs } = makeDeps({ scope: 'all', running: true, killed: ['a', 'b'], killedOther: 3 });
    expect(await handleSupervisorShutdown({ scope: 'all', yes: true, timeout: '9000' }, deps)).toBe(0);
    expect(core.shutdownSupervisor).toHaveBeenCalledWith({ scope: 'all', timeoutMs: 9000 });
    expect(deps.confirm).not.toHaveBeenCalled();
    const out = logs.join('\n');
    expect(out).toMatch(/Killed 2 session\(s\): a, b/);
    expect(out).toMatch(/3 session\(s\) in other namespaces/);
  });

  it('rejects an unknown scope and a bad timeout', async () => {
    const a = makeDeps({ scope: 'control', running: true });
    expect(await handleSupervisorShutdown({ scope: 'everything' }, a.deps)).toBe(1);
    expect(a.errors.join('\n')).toMatch(/'control' or 'all'/);
    const b = makeDeps({ scope: 'control', running: true });
    expect(await handleSupervisorShutdown({ timeout: '-5' }, b.deps)).toBe(1);
    expect(b.errors.join('\n')).toMatch(/positive integer/);
  });

  it('backend failure → exit 1 with message, core still disposed', async () => {
    const { core, deps, errors } = makeDeps(new Error('CapabilityUnsupported: shutdown.scope'));
    expect(await handleSupervisorShutdown({ scope: 'all', yes: true }, deps)).toBe(1);
    expect(errors.join('\n')).toMatch(/shutdown failed: CapabilityUnsupported/);
    expect(core.dispose).toHaveBeenCalled();
  });

  it('backend module load failure → exit 1', async () => {
    const { deps, errors } = makeDeps(
      { scope: 'control', running: true },
      { createCore: vi.fn(async () => { throw new Error('Cannot find module'); }) }
    );
    expect(await handleSupervisorShutdown({}, deps)).toBe(1);
    expect(errors.join('\n')).toMatch(/terminal backend unavailable/);
  });
});
