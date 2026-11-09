/**
 * win32 owner-only ACL branch (owner-ruling #11).
 *
 * Covers the platform branch + icacls argv construction WITHOUT spawning icacls
 * (execFileSync + os.userInfo are mocked). POSIX behavior is asserted to be a no-op,
 * so the existing 0o600 write path is unaffected.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildIcaclsArgs, secureFilePermissions } from './credentials.js';
import * as cp from 'node:child_process';
import * as os from 'node:os';

vi.mock('node:child_process');

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return { ...actual, userInfo: vi.fn(() => ({ username: 'alice' })) };
});

const WIN_PATH = 'C:\\Users\\alice\\.ist\\credentials.json';

describe('buildIcaclsArgs', () => {
  it('constructs owner-only argv: strip inheritance + grant current user Full', () => {
    expect(buildIcaclsArgs(WIN_PATH, 'alice')).toEqual([
      WIN_PATH,
      '/inheritance:r',
      '/grant:r',
      'alice:F',
    ]);
  });
});

describe('secureFilePermissions', () => {
  beforeEach(() => {
    vi.mocked(os.userInfo).mockReturnValue({ username: 'alice' } as os.UserInfo<string>);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('win32: runs icacls with owner-only args', () => {
    vi.mocked(cp.execFileSync).mockReturnValue(Buffer.from(''));
    secureFilePermissions(WIN_PATH, 'win32');
    expect(cp.execFileSync).toHaveBeenCalledWith(
      'icacls',
      [WIN_PATH, '/inheritance:r', '/grant:r', 'alice:F'],
      { stdio: 'ignore' },
    );
  });

  it('posix (linux): is a no-op — never spawns icacls', () => {
    secureFilePermissions('/home/alice/.ist/credentials.json', 'linux');
    expect(cp.execFileSync).not.toHaveBeenCalled();
  });

  it('posix (darwin): is a no-op — never spawns icacls', () => {
    secureFilePermissions('/Users/alice/.ist/credentials.json', 'darwin');
    expect(cp.execFileSync).not.toHaveBeenCalled();
  });

  it('win32 fail-safe: icacls failure warns but does NOT throw', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(cp.execFileSync).mockImplementation(() => {
      throw new Error('icacls: Access is denied.');
    });
    expect(() => secureFilePermissions(WIN_PATH, 'win32')).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('failed to apply owner-only ACL');
  });
});
