/**
 * @ist/sesh CLI - Auth commands unit tests
 *
 * sesh no longer depends on @ist/cli-auth:
 *  - login/logout delegate to the IST auth CLI (informational output only).
 *  - whoami/status use a lightweight, local, sync contract reader of
 *    ~/.ist/credentials.json (auth-credential-schema), decoding token payload.exp.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// --- Test JWT helpers (local exp decode only; no network verify) ---
function makeJwt(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `header.${body}.signature`;
}
const validToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
const expiredToken = makeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });

const mockCreds = {
  uid: 'uid-123',
  token: validToken,
  username: 'bright-fox-7k2m',
  apiUrl: 'https://ist-identity-api.sisung-kim1.workers.dev',
  savedAt: 1234567890,
};

// credFile drives the mocked ~/.ist/credentials.json content.
// null => file missing (readFileSync throws).
let credFile: string | null = JSON.stringify(mockCreds);

vi.mock('os', () => ({
  homedir: vi.fn().mockReturnValue('/home/test'),
}));

vi.mock('fs', () => ({
  // package.json read at module load returns a version; credentials.json returns credFile.
  readFileSync: vi.fn((p: string) => {
    if (String(p).endsWith('credentials.json')) {
      if (credFile === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return credFile;
    }
    return JSON.stringify({ version: '0.3.0' });
  }),
  existsSync: vi.fn().mockReturnValue(true),
}));

vi.mock('@ist/sesh-session', () => ({
  handleStart: vi.fn().mockResolvedValue(0),
  handleList: vi.fn().mockResolvedValue(0),
  handleShow: vi.fn().mockReturnValue(0),
  handleSet: vi.fn().mockReturnValue(0),
  handleDelete: vi.fn().mockReturnValue(0),
  handleDeletePattern: vi.fn().mockReturnValue(0),
  handleArchive: vi.fn().mockReturnValue(0),
  handleRename: vi.fn().mockReturnValue(0),
}));

vi.mock('@ist/sesh-prompt', () => ({
  handlePrompt: vi.fn().mockReturnValue(0),
}));

vi.mock('./passthrough.js', () => ({
  passthrough: vi.fn().mockResolvedValue(0),
}));

vi.mock('@ist/loggable-core', () => ({
  FileSystemRegistry: vi.fn().mockImplementation(() => ({
    listProfiles: vi.fn().mockReturnValue([]),
    loadProfile: vi.fn(),
    saveProfile: vi.fn(),
    deleteProfile: vi.fn(),
  })),
}));

describe('Auth Commands', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let prevEnvToken: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    credFile = JSON.stringify(mockCreds);
    // Deterministic env: clear IST_SESSION_TOKEN unless a test sets it explicitly.
    prevEnvToken = process.env.IST_SESSION_TOKEN;
    delete process.env.IST_SESSION_TOKEN;
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    if (prevEnvToken === undefined) delete process.env.IST_SESSION_TOKEN;
    else process.env.IST_SESSION_TOKEN = prevEnvToken;
  });

  it('auth login delegates to the IST auth CLI (ist login)', async () => {
    const { run } = await import('./cli.js');
    await run(['auth', 'login']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ist login'));
  });

  it('auth logout delegates to the IST auth CLI (ist logout)', async () => {
    const { run } = await import('./cli.js');
    await run(['auth', 'logout']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ist logout'));
  });

  it('auth whoami shows username/uid when logged in', async () => {
    const { run } = await import('./cli.js');
    await run(['auth', 'whoami']);
    expect(consoleLogSpy).toHaveBeenCalledWith('Logged in as: bright-fox-7k2m');
    expect(consoleLogSpy).toHaveBeenCalledWith('uid: uid-123');
  });

  it('auth whoami shows not logged in message', async () => {
    credFile = null;
    const { run } = await import('./cli.js');
    await run(['auth', 'whoami']);
    expect(consoleLogSpy).toHaveBeenCalledWith('Not logged in. Run: ist login');
  });

  it('auth whoami shows expired warning when token expired', async () => {
    credFile = JSON.stringify({ ...mockCreds, token: expiredToken });
    const { run } = await import('./cli.js');
    await run(['auth', 'whoami']);
    expect(consoleLogSpy).toHaveBeenCalledWith('Logged in as: bright-fox-7k2m');
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('expired'));
  });

  it('auth whoami --json outputs JSON', async () => {
    const { run } = await import('./cli.js');
    await run(['auth', 'whoami', '--json']);
    const jsonCall = consoleLogSpy.mock.calls.find((call) =>
      typeof call[0] === 'string' && call[0].includes('"username"')
    );
    expect(jsonCall).toBeDefined();
  });

  it('auth status shows authenticated when valid', async () => {
    const { run } = await import('./cli.js');
    await run(['auth', 'status']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Authenticated'));
  });

  it('auth status exits 1 when not authenticated', async () => {
    credFile = null;
    const { run } = await import('./cli.js');
    await run(['auth', 'status']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Not authenticated'));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('auth status exits 1 when credentials expired', async () => {
    credFile = JSON.stringify({ ...mockCreds, token: expiredToken });
    const { run } = await import('./cli.js');
    await run(['auth', 'status']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('expired'));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('auth status authenticated via env IST_SESSION_TOKEN even with no credentials file', async () => {
    credFile = null; // no ~/.ist/credentials.json
    process.env.IST_SESSION_TOKEN = validToken; // env token is the authoritative source (afterEach restores)
    const { run } = await import('./cli.js');
    await run(['auth', 'status']);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Authenticated'));
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });
});
