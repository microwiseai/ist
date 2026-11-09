import { describe, it, expect } from 'vitest';
import { resolveAdapterExecutable, isExecutableAvailable, checkCliAvailability } from './cli-availability';

describe('resolveAdapterExecutable', () => {
  it('(a) resolveLaunchPrefix()[0] wins', () => {
    const adapter = {
      command: 'agy',
      resolveLaunchPrefix: () => ['C:\\x\\agy.exe', '--flag'],
      resolveExecutable: () => 'other',
    };
    expect(resolveAdapterExecutable(adapter, 'agy')).toBe('C:\\x\\agy.exe');
  });

  it('(b) resolveExecutable() when there is no resolveLaunchPrefix', () => {
    const adapter = { command: 'agy', resolveExecutable: () => 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe' };
    expect(resolveAdapterExecutable(adapter, 'agy')).toBe('C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe');
  });

  it('(c) command when the adapter has neither method', () => {
    expect(resolveAdapterExecutable({ command: 'cursor-agent' }, 'cursor')).toBe('cursor-agent');
  });

  it('a throwing method falls back to the next step', () => {
    const adapter = {
      command: 'agy',
      resolveLaunchPrefix: () => {
        throw new Error('boom');
      },
      resolveExecutable: () => {
        throw new Error('boom');
      },
    };
    expect(resolveAdapterExecutable(adapter, 'agy')).toBe('agy');
  });

  it('an empty/invalid result falls back', () => {
    expect(resolveAdapterExecutable({ command: 'x', resolveLaunchPrefix: () => [] }, 't')).toBe('x');
    expect(resolveAdapterExecutable({ command: 'x', resolveLaunchPrefix: () => 'not-array' }, 't')).toBe('x');
    expect(resolveAdapterExecutable({ command: 'x', resolveExecutable: () => '' }, 't')).toBe('x');
  });

  it('no adapter → the type name', () => {
    expect(resolveAdapterExecutable(undefined, 'claude')).toBe('claude');
  });
});

describe('isExecutableAvailable', () => {
  it('absolute path → existence check, no which/where', () => {
    const ran: string[] = [];
    const deps = { exists: (p: string) => p === '/opt/agy', run: (f: string, a: string[]) => void ran.push([f, ...a].join(' ')) };
    expect(isExecutableAvailable('/opt/agy', deps)).toBe(true);
    expect(isExecutableAvailable('/opt/missing', deps)).toBe(false);
    expect(ran).toEqual([]);
  });

  it('win32 absolute path is recognised on any host', () => {
    const p = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe';
    expect(isExecutableAvailable(p, { exists: (x) => x === p, run: () => { throw new Error('no'); } })).toBe(true);
  });

  it('bare name → which (posix) / where (win32)', () => {
    const ran: string[] = [];
    const run = (f: string, a: string[]) => void ran.push(JSON.stringify([f, ...a]));
    expect(isExecutableAvailable('claude', { platform: 'linux', run })).toBe(true);
    expect(isExecutableAvailable('claude', { platform: 'win32', run })).toBe(true);
    expect(ran).toEqual(['["which","claude"]', '["where","claude"]']);
  });

  it('bare name is passed as ONE argv element (no shell interpretation)', () => {
    const seen: string[][] = [];
    isExecutableAvailable('my cli;rm', { platform: 'linux', run: (f, a) => void seen.push([f, ...a]) });
    expect(seen).toEqual([['which', 'my cli;rm']]);
  });

  it('relative path → existence check against cwd, no which/where', () => {
    const ran: string[] = [];
    const run = (f: string) => void ran.push(f);
    expect(isExecutableAvailable('./bin/agy', { platform: 'linux', cwd: '/w', exists: (p) => p === '/w/bin/agy', run })).toBe(true);
    expect(
      isExecutableAvailable('bin\\agy.exe', { platform: 'win32', cwd: 'C:\\w', exists: (p) => p === 'C:\\w\\bin\\agy.exe', run })
    ).toBe(true);
    expect(isExecutableAvailable('./nope', { platform: 'linux', cwd: '/w', exists: () => false, run })).toBe(false);
    expect(ran).toEqual([]);
  });

  it('bare name not found → false', () => {
    expect(isExecutableAvailable('agy', { platform: 'linux', run: () => { throw new Error('nf'); } })).toBe(false);
  });
});

describe('checkCliAvailability', () => {
  it('returns the executable actually checked', () => {
    const exe = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe';
    const adapter = { command: 'agy', resolveExecutable: () => exe };
    expect(checkCliAvailability(adapter, 'agy', { exists: () => false })).toEqual({ ok: false, checked: exe });
    expect(checkCliAvailability(adapter, 'agy', { exists: (p) => p === exe })).toEqual({ ok: true, checked: exe });
  });
});
