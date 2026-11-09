import { describe, it, expect } from 'vitest'
import { spawnDetachedOutsideJob, HELPER_PS } from './winLaunch.js'

function deps(out: string | Error, platform: NodeJS.Platform = 'win32') {
  const spawned: string[][] = []
  const helperEnvs: NodeJS.ProcessEnv[] = []
  return {
    spawned,
    helperEnvs,
    d: {
      platform,
      runHelper: async (_s: string, env: NodeJS.ProcessEnv) => {
        helperEnvs.push(env)
        if (out instanceof Error) throw out
        return out
      },
      nodeSpawn: (exe: string, args: string[]) => void spawned.push([exe, ...args]),
    },
  }
}

describe('spawnDetachedOutsideJob (P2)', () => {
  it('non-win32 → plain node spawn, no helper', async () => {
    const t = deps('x', 'linux')
    expect(await spawnDetachedOutsideJob('/w.js', {}, t.d)).toBe('node')
    expect(t.helperEnvs).toEqual([])
    expect(t.spawned[0][1]).toBe('/w.js')
  })

  it.each(['plain 12', 'task 0', 'breakaway 34', 'wmi 56'])('helper "%s" → that method, no node spawn', async (out) => {
    const t = deps(`noise\r\n${out}\r\n`)
    expect(await spawnDetachedOutsideJob('C:\\w.js', { IST_SUPERVISOR_PIPE: 'p' }, t.d)).toBe(out.split(' ')[0])
    expect(t.spawned).toEqual([])
    const e = t.helperEnvs[0]
    expect(e.IST_SUPERVISOR_PIPE).toBe('p')
    expect(e.IST_LAUNCH_CMD).toContain('"C:\\w.js"')
    const b64 = e.IST_LAUNCH_WMI_CMD!.split(' ').find((p) => !p.startsWith('"'))!
    expect(JSON.parse(Buffer.from(b64, 'base64').toString())).toEqual({ IST_SUPERVISOR_PIPE: 'p' })
  })

  it('task args carry only IST_* variables', async () => {
    const t = deps('task 0')
    await spawnDetachedOutsideJob('C:\\w.js', { IST_SUPERVISOR_PIPE: 'p', SECRET_TOKEN: 's', Path: 'x' }, t.d)
    const args = t.helperEnvs[0].IST_LAUNCH_TASK_ARGS!
    expect(args).toContain('--merge-detach')
    const b64 = args.split(' ').find((p) => !p.startsWith('"') && !p.startsWith('--'))!
    expect(JSON.parse(Buffer.from(b64, 'base64').toString())).toEqual({ IST_SUPERVISOR_PIPE: 'p' })
  })

  it('IST_SUPERVISOR_LAUNCH forces a path; unknown values are ignored', async () => {
    for (const [v, want] of [['task', 'task'], ['breakaway', 'breakaway'], ['wmi', 'wmi'], ['bogus', '']]) {
      const t = deps('plain 1')
      await spawnDetachedOutsideJob('C:\\w.js', { IST_SUPERVISOR_LAUNCH: v }, t.d)
      expect(t.helperEnvs[0].IST_LAUNCH_FORCE).toBe(want)
    }
  })

  it('helper failure or FAIL output → node spawn fallback', async () => {
    for (const out of [new Error('no powershell'), 'FAIL 87', '']) {
      const t = deps(out)
      expect(await spawnDetachedOutsideJob('C:\\w.js', {}, t.d)).toBe('node')
      expect(t.spawned.length).toBe(1)
    }
  })

  it('IST_SUPERVISOR_BREAKAWAY=0 → node spawn only', async () => {
    const t = deps('plain 1')
    expect(await spawnDetachedOutsideJob('C:\\w.js', { IST_SUPERVISOR_BREAKAWAY: '0' }, t.d)).toBe('node')
    expect(t.helperEnvs).toEqual([])
  })

  it('huge env → no WMI command (helper reports FAIL instead of a truncated env)', async () => {
    const t = deps('breakaway 1')
    await spawnDetachedOutsideJob('C:\\w.js', { BIG: 'x'.repeat(40000) }, t.d)
    expect(t.helperEnvs[0].IST_LAUNCH_WMI_CMD).toBe('')
  })

  it('helper script clears its IST_LAUNCH_* inputs before CreateProcess (not inherited by the daemon)', () => {
    expect(HELPER_PS.indexOf('Remove-Item Env:IST_LAUNCH_CMD')).toBeLessThan(HELPER_PS.indexOf('[IstLaunch]::Run'))
    expect(HELPER_PS).toContain('-RunLevel Limited')
    expect(HELPER_PS).toContain('Unregister-ScheduledTask')
  })
})
