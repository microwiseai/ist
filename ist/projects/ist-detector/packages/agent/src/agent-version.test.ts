/**
 * Agent version reporting: agentVersion (+ snapshotVersion/snapshotName) is
 * read fail-soft and stamped onto the /api/agent/register payload.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:19999',
  getDetectionServers: () => ['http://localhost:19999'],
  getStatsServer: () => 'http://localhost:19998',
  getMachineId: () => 'test-machine-id-12345',
  getLoggedInUserId: () => 'test-user',
  getToken: () => 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJ0ZXN0LXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.sig', // valid IST JWT {uid:'test-user', exp:2100} — S4 fail-closed gate requires one
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {}
}))

import { getAgentVersion, readSnapshotInfo, getAgentVersionInfo } from './agent-version.js'
import { MultiSessionAgent } from './multi-agent.js'

const PKG_VERSION: string = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8')
).version

let tmp: string
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-version-')) })
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

function writeTmp(name: string, content: string): string {
  const p = path.join(tmp, name)
  fs.writeFileSync(p, content)
  return p
}

describe('getAgentVersion', () => {
  it('returns this package.json version by default', () => {
    expect(getAgentVersion()).toBe(PKG_VERSION)
    expect(PKG_VERSION).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('is fail-soft on a missing / malformed package.json', () => {
    expect(getAgentVersion(path.join(tmp, 'nope.json'))).toBeUndefined()
    expect(getAgentVersion(writeTmp('bad.json', '{not json'))).toBeUndefined()
    expect(getAgentVersion(writeTmp('nover.json', '{"name":"x"}'))).toBeUndefined()
  })
})

describe('readSnapshotInfo', () => {
  it('reads name/version from the snapshot CLI current.json', () => {
    const f = writeTmp('current.json', JSON.stringify({ name: '@ist/beta', version: '0.1.14', packages: [] }))
    expect(readSnapshotInfo(f)).toEqual({ snapshotName: '@ist/beta', snapshotVersion: '0.1.14' })
  })

  it('returns {} when no snapshot is installed or the record is corrupt', () => {
    expect(readSnapshotInfo(path.join(tmp, 'absent.json'))).toEqual({})
    expect(readSnapshotInfo(writeTmp('corrupt.json', '[1,2'))).toEqual({})
    expect(readSnapshotInfo(writeTmp('arr.json', '[]'))).toEqual({})
  })

  it('omits empty / non-string fields', () => {
    const f = writeTmp('partial.json', JSON.stringify({ name: '', version: 3 }))
    expect(readSnapshotInfo(f)).toEqual({})
  })

  it('honours IST_SNAPSHOT_CURRENT_FILE for the default path', () => {
    const f = writeTmp('env.json', JSON.stringify({ name: '@ist/minimal', version: '0.5.5' }))
    const prev = process.env.IST_SNAPSHOT_CURRENT_FILE
    process.env.IST_SNAPSHOT_CURRENT_FILE = f
    try {
      expect(readSnapshotInfo()).toEqual({ snapshotName: '@ist/minimal', snapshotVersion: '0.5.5' })
    } finally {
      if (prev === undefined) delete process.env.IST_SNAPSHOT_CURRENT_FILE
      else process.env.IST_SNAPSHOT_CURRENT_FILE = prev
    }
  })
})

describe('getAgentVersionInfo', () => {
  it('combines agent + snapshot info and omits unknown fields', () => {
    const snap = writeTmp('combo.json', JSON.stringify({ name: '@ist/beta', version: '0.1.14' }))
    expect(getAgentVersionInfo({ snapshotFile: snap })).toEqual({
      agentVersion: PKG_VERSION, snapshotName: '@ist/beta', snapshotVersion: '0.1.14',
    })
    const info = getAgentVersionInfo({ snapshotFile: path.join(tmp, 'none.json') })
    expect(info).toEqual({ agentVersion: PKG_VERSION })
    expect('snapshotVersion' in info).toBe(false)
  })
})

describe('register payload carries version info', () => {
  const requests: Array<{ path: string; body: any }> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed: any = null
      try { parsed = JSON.parse(body) } catch {}
      requests.push({ path: req.url || '', body: parsed })
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: true, sessionId: parsed?.sessionId }))
    })
  })
  let port = 0
  let agent: any
  let prevEnv: string | undefined

  beforeAll(async () => {
    port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)))
  })
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())) })
  afterEach(() => {
    try { agent?.stop() } catch {}
    requests.length = 0
    if (prevEnv === undefined) delete process.env.IST_SNAPSHOT_CURRENT_FILE
    else process.env.IST_SNAPSHOT_CURRENT_FILE = prevEnv
  })

  function makeAgent(): any {
    return new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:19998',
      userId: 'test-user',
      enableTokenTracking: false,
    })
  }
  const session = () => ({
    sessionName: 'ist--v', displayName: 'v', cliType: 'claude', registered: false,
    currentPollInterval: 200, burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0,
  })

  it('sends agentVersion + snapshotVersion/snapshotName on /api/agent/register', async () => {
    prevEnv = process.env.IST_SNAPSHOT_CURRENT_FILE
    process.env.IST_SNAPSHOT_CURRENT_FILE = writeTmp('reg.json', JSON.stringify({ name: '@ist/beta', version: '0.1.14' }))
    agent = makeAgent()
    expect(await agent.httpRegisterSession(session())).toBe(true)
    const reg = requests.find((r) => r.path === '/api/agent/register')
    expect(reg?.body).toMatchObject({
      sessionId: 'v', agentVersion: PKG_VERSION, snapshotVersion: '0.1.14', snapshotName: '@ist/beta',
    })
  })

  it('omits snapshot fields (but still sends agentVersion) when no snapshot is installed', async () => {
    prevEnv = process.env.IST_SNAPSHOT_CURRENT_FILE
    process.env.IST_SNAPSHOT_CURRENT_FILE = path.join(tmp, 'not-installed.json')
    agent = makeAgent()
    expect(await agent.httpRegisterSession(session())).toBe(true)
    const reg = requests.find((r) => r.path === '/api/agent/register')
    expect(reg?.body.agentVersion).toBe(PKG_VERSION)
    expect('snapshotVersion' in reg!.body).toBe(false)
    expect('snapshotName' in reg!.body).toBe(false)
  })
})
