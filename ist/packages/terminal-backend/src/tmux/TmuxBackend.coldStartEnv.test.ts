/**
 * D2 cold-start env-leak guard (security-mgr policy T2, sesh-mgr impl).
 *
 * Unit-level: assert that `coldStartEnvDeny` makes createSession run the `new-session` command
 * with a child env that has the sensitive keys stripped — WITHOUT altering the emitted command
 * string (byte-identity) and WITHOUT touching mechanism-A create-time env (`-e KEY=VAL`).
 *
 * No real tmux needed: a fake executor records both the command string AND the options.env it
 * was invoked with. Behavioral end-to-end (real server global + pane environ) is covered by the
 * dry-run harness described in DESIGN.md §D2.
 */
import { describe, it, expect } from 'vitest'
import { TmuxBackend } from './TmuxBackend.js'
import type { CommandExecutor, ExecResult } from '../exec.js'

function recordingExec() {
  const calls: { command: string[]; env?: NodeJS.ProcessEnv }[] = []
  const exec: CommandExecutor = {
    async runArgv(file, args, options): Promise<ExecResult> {
      calls.push({ command: [file, ...args], env: options?.env })
      return { stdout: '', stderr: '' }
    },
  }
  return { exec, calls }
}

const DENY: (string | RegExp)[] = ['IST_SESSION_TOKEN', 'JWT_SECRET', /_(TOKEN|SECRET|KEY)$/i]

describe('TmuxBackend — D2 cold-start env-leak guard', () => {
  it('default (no coldStartEnvDeny): new-session runs with inherited env (no env override)', async () => {
    const { exec, calls } = recordingExec()
    const b = new TmuxBackend({ exec })
    await b.createSession('s', { command: 'cat' })
    expect(calls).toHaveLength(1)
    expect(calls[0].env).toBeUndefined() // byte+behavior-identical to legacy exec(command)
  })

  it('with coldStartEnvDeny: sensitive keys stripped from the new-session child env', async () => {
    process.env.IST_SESSION_TOKEN = 'SECRET_TOK'
    process.env.JWT_SECRET = 'SECRET_JWT'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'vend_tok'
    process.env.AWS_SECRET_ACCESS_KEY = 'aws'
    process.env.D2_BENIGN_VAR = 'benign'
    try {
      const { exec, calls } = recordingExec()
      const b = new TmuxBackend({ exec, coldStartEnvDeny: DENY })
      await b.createSession('s', { command: 'cat' })

      const env = calls[0].env
      expect(env).toBeDefined()
      // sensitive keys removed
      expect(env!.IST_SESSION_TOKEN).toBeUndefined()
      expect(env!.JWT_SECRET).toBeUndefined()
      expect(env!.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined() // matches *_TOKEN
      expect(env!.AWS_SECRET_ACCESS_KEY).toBeUndefined() // matches *_KEY
      // benign vars preserved
      expect(env!.D2_BENIGN_VAR).toBe('benign')
      expect(env!.PATH).toBe(process.env.PATH)
    } finally {
      delete process.env.IST_SESSION_TOKEN
      delete process.env.JWT_SECRET
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
      delete process.env.AWS_SECRET_ACCESS_KEY
      delete process.env.D2_BENIGN_VAR
    }
  })

  it('command STRING is byte-identical whether or not the guard is enabled', async () => {
    const a = recordingExec()
    const withGuard = recordingExec()
    await new TmuxBackend({ exec: a.exec }).createSession('s', { command: 'cat', cwd: '/tmp' })
    await new TmuxBackend({ exec: withGuard.exec, coldStartEnvDeny: DENY }).createSession('s', {
      command: 'cat',
      cwd: '/tmp',
    })
    expect(withGuard.calls[0].command).toEqual(a.calls[0].command)
  })

  it('mechanism-A create-time env (opts.env → -e KEY=VAL) is emitted on argv, not from child env', async () => {
    const { exec, calls } = recordingExec()
    const b = new TmuxBackend({ exec, coldStartEnvDeny: DENY })
    await b.createSession('s', { command: 'cat', env: { CLAUDE_CODE_X: 'v' } })
    const argv = calls[0].command
    expect(argv[argv.indexOf('-e') + 1]).toBe('CLAUDE_CODE_X=v') // survives on argv
  })
})
