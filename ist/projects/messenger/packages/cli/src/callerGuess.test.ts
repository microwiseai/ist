import { describe, it, expect } from 'vitest'
import { guessCallerFromAncestors, linuxProc, type ProcReader } from './callerGuess.js'

interface P { comm: string; cmdline: string[]; ppid: number }

function proc(table: Record<number, P>): ProcReader & { visited: number[] } {
  const visited: number[] = []
  return {
    visited,
    comm: (pid) => table[pid]?.comm ?? null,
    cmdline: (pid) => { visited.push(pid); return table[pid]?.cmdline ?? null },
    ppidOf: (pid) => table[pid]?.ppid ?? null,
  }
}

const SMON = ['node', '/x/node_modules/@ist/smon-approval/dist/index.js']
// Stand-in for eventLog.guessIstCaller
const guess = (args: string[]) => {
  for (const a of args) {
    const m = /node_modules\/@ist\/([^/]+)\//.exec(a)
    if (m) return `${m[1]}@1.0.0`
  }
  return null
}

describe('guessCallerFromAncestors', () => {
  it('direct parent is the @ist program', () => {
    expect(guessCallerFromAncestors(10, proc({ 10: { comm: 'node', cmdline: SMON, ppid: 1 } }), guess)).toBe('smon-approval@1.0.0')
  })

  it("execSync('imessenger approve …'): parent /bin/sh -c → grandparent", () => {
    const p = proc({
      10: { comm: 'sh', cmdline: ['/bin/sh', '-c', 'imessenger approve w'], ppid: 20 },
      20: { comm: 'node', cmdline: SMON, ppid: 1 },
    })
    expect(guessCallerFromAncestors(10, p, guess)).toBe('smon-approval@1.0.0')
    expect(p.visited).toEqual([10, 20])
  })

  it.each(['bash', 'dash', 'zsh'])('climbs through %s', (sh) => {
    const p = proc({
      10: { comm: sh, cmdline: [sh, '-c', 'x'], ppid: 20 },
      20: { comm: 'node', cmdline: SMON, ppid: 1 },
    })
    expect(guessCallerFromAncestors(10, p, guess)).toBe('smon-approval@1.0.0')
  })

  it('two shells, then the program (3 levels) → found', () => {
    const p = proc({
      10: { comm: 'sh', cmdline: ['sh'], ppid: 20 },
      20: { comm: 'bash', cmdline: ['bash'], ppid: 30 },
      30: { comm: 'node', cmdline: SMON, ppid: 1 },
    })
    expect(guessCallerFromAncestors(10, p, guess)).toBe('smon-approval@1.0.0')
  })

  it('stops after 3 levels', () => {
    const p = proc({
      10: { comm: 'sh', cmdline: ['sh'], ppid: 20 },
      20: { comm: 'sh', cmdline: ['sh'], ppid: 30 },
      30: { comm: 'sh', cmdline: ['sh'], ppid: 40 },
      40: { comm: 'node', cmdline: SMON, ppid: 1 },
    })
    expect(guessCallerFromAncestors(10, p, guess)).toBeNull()
    expect(p.visited).toEqual([10, 20, 30])
  })

  it('does not climb past a non-shell parent', () => {
    const p = proc({
      10: { comm: 'claude', cmdline: ['claude'], ppid: 20 },
      20: { comm: 'node', cmdline: SMON, ppid: 1 },
    })
    expect(guessCallerFromAncestors(10, p, guess)).toBeNull()
    expect(p.visited).toEqual([10])
  })

  it('unreadable /proc or a throwing reader → null', () => {
    expect(guessCallerFromAncestors(10, proc({}), guess)).toBeNull()
    const boom: ProcReader = { comm: () => { throw new Error('x') }, cmdline: () => [], ppidOf: () => 1 }
    expect(guessCallerFromAncestors(10, boom, guess)).toBeNull()
  })
})

describe.skipIf(process.platform !== 'linux')('linuxProc', () => {
  it('reads this process: comm, cmdline, ppid', () => {
    expect(linuxProc.ppidOf(process.pid)).toBe(process.ppid)
    expect(linuxProc.cmdline(process.pid)?.length).toBeGreaterThan(0)
    expect(typeof linuxProc.comm(process.pid)).toBe('string')
    expect(linuxProc.comm(2 ** 30)).toBeNull()
  })
})
