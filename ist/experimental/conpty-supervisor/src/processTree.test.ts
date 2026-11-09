/**
 * H2 prep: findSessionForPid — pure parts (parse / ancestry / match) + a real Linux run over a
 * PipeServer (real pty, /proc parent chain). The win32 table reader (PowerShell CIM) shares the
 * parser tested here; its live run is a Windows check.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Supervisor } from './Supervisor.js'
import { PipeServer } from './pipe-server.js'
import { PipeClient } from './pipe-client.js'
import type { IPtyModule } from './pty-types.js'
import { ancestorsOf, findSessionForPid, parseProcessLines, readProcessTable, sessionForAncestry, type ProcessTable } from './processTree.js'

const require = createRequire(import.meta.url)
const nodePty = require('node-pty') as IPtyModule
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function table(rows: Array<[number, number, number?]>): ProcessTable {
  return new Map(rows.map(([pid, ppid, created]) => [pid, { pid, ppid, created }]))
}

describe('processTree pure parts', () => {
  it('parseProcessLines: "pid ppid created" lines, CRLF, junk skipped, created 0 → unknown', () => {
    const t = parseProcessLines('4 0 0\r\n100 4 1700000000000\r\n\r\nWARNING x\r\n200 100 1700000000500\r\n')
    expect([...t.keys()]).toEqual([4, 100, 200])
    expect(t.get(4)).toEqual({ pid: 4, ppid: 0, created: undefined })
    expect(t.get(200)).toEqual({ pid: 200, ppid: 100, created: 1700000000500 })
  })

  it('ancestorsOf: walks up; stops at unknown parent, loop, maxDepth, and pid reuse', () => {
    const t = table([[1, 0, 1], [10, 1, 5], [20, 10, 6], [30, 20, 7]])
    expect(ancestorsOf(30, t)).toEqual([30, 20, 10, 1])
    expect(ancestorsOf(30, t, 2)).toEqual([30, 20, 10])
    expect(ancestorsOf(99, t)).toEqual([])
    // parent 10 was "created" after child 40 → 10 is a reused number, not 40's real parent.
    const reuse = table([[10, 1, 50], [40, 10, 20], [1, 0, 1]])
    expect(ancestorsOf(40, reuse)).toEqual([40])
    const loop = table([[5, 6], [6, 5]])
    expect(ancestorsOf(5, loop)).toEqual([5, 6])
    expect(ancestorsOf(10, table([[10, 77]]))).toEqual([10]) // parent exited (not in table)
  })

  it('sessionForAncestry: nearest session wins; pty pid or host pid; none → null', () => {
    const sessions = [{ name: 'ist--a', pid: 20, hostPid: 15 }, { name: 'ist--b', pid: 50, hostPid: 45 }]
    expect(sessionForAncestry([30, 20, 15, 1], sessions)).toBe('ist--a')
    expect(sessionForAncestry([16, 15, 1], sessions)).toBe('ist--a') // e.g. conhost under the host
    expect(sessionForAncestry([60, 50, 45], sessions)).toBe('ist--b')
    expect(sessionForAncestry([9, 1], sessions)).toBeNull()
    expect(sessionForAncestry([], sessions)).toBeNull()
  })

  it('findSessionForPid with injected sessions + table; invalid pid / no sessions → null, never throws', async () => {
    const t = table([[1, 0], [15, 1], [20, 15], [30, 20]])
    const sessions = [{ name: 'ist--a', pid: 20, hostPid: 15 }]
    expect(await findSessionForPid(30, { sessions, processTable: t })).toBe('ist--a')
    expect(await findSessionForPid(1, { sessions, processTable: t })).toBeNull()
    expect(await findSessionForPid(0, { sessions, processTable: t })).toBeNull()
    expect(await findSessionForPid(30, { sessions: [], processTable: t })).toBeNull()
    expect(await findSessionForPid(30, { pipePath: path.join(os.tmpdir(), `nope-${process.pid}.sock`), processTable: t, timeoutMs: 500 })).toBeNull()
  })
})

describe.skipIf(process.platform !== 'linux')('findSessionForPid — real pty over a PipeServer (Linux /proc)', () => {
  let server: PipeServer | undefined
  let sup: Supervisor | undefined
  afterEach(async () => {
    sup?.shutdown()
    await server?.close()
  })

  it('a grandchild process inside a session maps to that session; this test process maps to null', async () => {
    sup = new Supervisor({ ptyModule: nodePty, platform: 'linux', defaultShell: 'bash' })
    const sock = path.join(os.tmpdir(), `ist-ptree-${process.pid}-${Math.random().toString(36).slice(2)}.sock`)
    server = new PipeServer({ path: sock, supervisor: sup })
    await server.listen()
    const c = new PipeClient({ path: sock })
    await c.connect()
    const pidFile = path.join(os.tmpdir(), `ist-ptree-${process.pid}.pid`)
    // bash → bash -c (subshell) → sleep: the sleep is a grandchild of the pty root.
    await c.create('ist--pt', { command: 'bash', args: ['--norc', '-c', `(sleep 30 & echo $! > ${pidFile}; wait)`] })
    await c.create('ist--other', { command: 'bash', args: ['--norc', '-c', 'sleep 30'] })
    c.close()
    let leaf = 0
    for (let i = 0; i < 100 && !leaf; i++) {
      await sleep(50)
      try {
        leaf = Number(fs.readFileSync(pidFile, 'utf8').trim())
      } catch {
        /* not yet */
      }
    }
    fs.rmSync(pidFile, { force: true })
    expect(leaf).toBeGreaterThan(0)
    expect(await findSessionForPid(leaf, { pipePath: sock })).toBe('ist--pt')
    expect(await findSessionForPid(process.pid, { pipePath: sock })).toBeNull()
    const t = await readProcessTable()
    expect(t?.get(process.pid)?.ppid).toBe(process.ppid)
  })
})
