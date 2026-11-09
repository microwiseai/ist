/**
 * Recorded-process cleanup — real processes (no tmux). Replaces the pkill pattern safeguard.
 * Every process spawned here is tracked and SIGKILLed by its own pid (or its own detached group) in
 * afterAll (no pkill).
 */
import { describe, it, expect, afterAll } from 'vitest'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { captureIdentity, inspectProcess, killRecordedProcess, streamerMarker, __inspectWithPs } from './process-identity'
import { FileSystemRegistry } from './registry/FileSystemRegistry'
import { rmOwnTempDir } from './test-support/test-cleanup'

const spawned: number[] = []
/** Detached process groups this file created (leader pid = pgid); SIGKILLed as a group by that pid. */
const spawnedGroups: number[] = []
afterAll(() => {
  for (const pgid of spawnedGroups) {
    try {
      process.kill(-pgid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
  for (const pid of spawned) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Detached node process (own process group) whose argv contains `label`; optional grandchild. */
async function spawnFake(label: string, withChild = false): Promise<{ pid: number; childPid?: number }> {
  const script = withChild
    ? `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`
    : `setInterval(()=>{},1000)`
  const p = spawn(process.execPath, ['-e', script, label], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  p.unref()
  spawned.push(p.pid!)
  let childPid: number | undefined
  if (withChild) {
    childPid = await new Promise<number>((r) => p.stdout!.once('data', (d) => r(Number(String(d).trim()))))
    spawned.push(childPid)
  }
  p.stdout!.destroy()
  await sleep(150)
  return { pid: p.pid!, childPid }
}

describe('killRecordedProcess', () => {
  const M = (tag: string) => streamerMarker(`lgpid-${tag}-${process.pid}`)

  it('kills the recorded process AND its process group (start time + marker match)', async () => {
    const { pid, childPid } = await spawnFake(M('group'), true)
    const identity = captureIdentity(pid)!
    expect(identity).toBeDefined()
    expect(killRecordedProcess({ pid, identity, marker: M('group') })).toBe('killed')
    await sleep(300)
    expect(alive(pid)).toBe(false)
    expect(alive(childPid!)).toBe(false)
  })

  it('exec chain (node via a wrapper/shim): same pid + start time, new cmdline → still killed', async () => {
    const marker = M('exec')
    const p = spawn('/bin/sh', ['-c', `exec "${process.execPath}" -e 'setInterval(()=>{},1000)' "${marker}"`], {
      detached: true,
      stdio: 'ignore',
    })
    p.unref()
    spawned.push(p.pid!)
    const identity = captureIdentity(p.pid!)! // may be read before or after the exec
    await sleep(300)
    expect(killRecordedProcess({ pid: p.pid, identity, marker })).toBe('killed')
    await sleep(300)
    expect(alive(p.pid!)).toBe(false)
  })

  it('pid reuse: start time differs → mismatch, process untouched', async () => {
    const { pid } = await spawnFake(M('reuse'))
    const real = captureIdentity(pid)!
    expect(killRecordedProcess({ pid, identity: { start: real.start + '0' }, marker: M('reuse') })).toBe('mismatch')
    await sleep(200)
    expect(alive(pid)).toBe(true)
  })

  it('right start time but not this session’s streamer (marker absent) → mismatch', async () => {
    const { pid } = await spawnFake('lgpid-nomarker')
    expect(killRecordedProcess({ pid, identity: captureIdentity(pid), marker: M('nomarker') })).toBe('mismatch')
    expect(alive(pid)).toBe(true)
  })

  it('old record (no start time): killed only if the cmdline carries the streamer marker', async () => {
    const streamer = await spawnFake(M('legacy'))
    const other = await spawnFake(`lgpid-legacy-${process.pid} not-a-streamer`)
    expect(killRecordedProcess({ pid: other.pid, marker: M('legacy') })).toBe('mismatch')
    expect(killRecordedProcess({ pid: streamer.pid, marker: M('legacy') })).toBe('killed')
    await sleep(300)
    expect(alive(streamer.pid)).toBe(false)
    expect(alive(other.pid)).toBe(true)
  })

  it('no marker → unverifiable, untouched', async () => {
    const { pid } = await spawnFake(M('bare'))
    expect(killRecordedProcess({ pid, identity: captureIdentity(pid) })).toBe('unverifiable')
    expect(alive(pid)).toBe(true)
  })

  it('failure outcomes never throw: not recorded / gone / not ours', async () => {
    expect(killRecordedProcess({})).toBe('not-recorded')
    const c = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await new Promise((r) => c.once('exit', r))
    expect(killRecordedProcess({ pid: c.pid, identity: { start: 'x' }, marker: 'm' })).toBe('gone')
    expect(killRecordedProcess({ pid: 1, identity: { start: 'x' }, marker: 'm' })).toMatch(/denied|mismatch/)
  })

  it('ps source (macOS/BSD path) reads the same process consistently', async () => {
    const { pid } = await spawnFake('lgpid-ps')
    const a = __inspectWithPs(pid)
    const b = __inspectWithPs(pid)
    expect(a).not.toBeNull()
    expect(a!.identity).toEqual(b!.identity)
    expect(a!.pgid).toBe(pid)
    expect(a!.cmdline).toContain('lgpid-ps')
    expect(inspectProcess(pid)!.pgid).toBe(pid)
  })
})

describe('removeActiveSession — no more pattern kills', () => {
  const PREFIX = 'ist-pidrec-'
  const base = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX))
  const registry = new FileSystemRegistry({ basePath: base, prefix: 'lgpr' })
  registry.initAppDir()
  afterAll(() => rmOwnTempDir(base, PREFIX))
  const rec = (name: string, tmux: string, extra: object = {}) =>
    registry.saveActiveSession(name, {
      tmux_session: tmux,
      log_dir: base,
      started_at: 'x',
      current_log_file: 'x.txt',
      current_timestamp: 'x',
      ...extra,
    })

  it('an unrelated process whose command line contains the session name SURVIVES', async () => {
    const tmux = `lgpr-victim-${process.pid}`
    const victim = await spawnFake(`node.* ${tmux} editor-or-shell`)
    rec('victim', tmux)
    registry.removeActiveSession('victim', { silent: true })
    await sleep(400)
    expect(alive(victim.pid)).toBe(true)
  })

  it('the recorded streamer (identity match) is killed; a bystander with the same name survives', async () => {
    const tmux = `lgpr-own-${process.pid}`
    const streamer = await spawnFake(streamerMarker(tmux))
    const bystander = await spawnFake(`tail -f /tmp/${tmux}.log`)
    rec('own', tmux, { processor_pid: streamer.pid, processor_identity: captureIdentity(streamer.pid) })
    registry.removeActiveSession('own', { silent: true })
    await sleep(400)
    expect(alive(streamer.pid)).toBe(false)
    expect(alive(bystander.pid)).toBe(true)
  })

  // Owner negative tests (A2): what a `pkill -f <session>` pattern kill would have hit must survive.
  it('a bash process with the session name on its command line SURVIVES (recorded streamer still killed)', async () => {
    const tmux = `lgpr-bash-${process.pid}`
    const streamer = await spawnFake(streamerMarker(tmux))
    // `bash -c '<script>' <name>`: <name> becomes $0, so it stays in bash's argv; two commands keep
    // bash itself alive (no exec optimisation), so the name is really on a live command line.
    const b = spawn('bash', ['-c', 'sleep 300; true', tmux], { detached: true, stdio: 'ignore' })
    b.unref()
    spawned.push(b.pid!)
    spawnedGroups.push(b.pid!) // its `sleep` child is in the same (own) group
    await sleep(200)
    expect(inspectProcess(b.pid!)!.cmdline).toContain(tmux) // precondition: a pattern kill would match
    rec('bash', tmux, { processor_pid: streamer.pid, processor_identity: captureIdentity(streamer.pid) })
    registry.removeActiveSession('bash', { silent: true })
    await sleep(400)
    expect(alive(streamer.pid)).toBe(false)
    expect(alive(b.pid!)).toBe(true)
  })

  it('similar names (<s>-x, x<s>) and another session’s streamer SURVIVE', async () => {
    const tmux = `lgpr-sim-${process.pid}`
    const other = `lgpr-other-${process.pid}`
    const streamer = await spawnFake(streamerMarker(tmux))
    const suffix = await spawnFake(`${tmux}-x`)
    const prefix = await spawnFake(`x${tmux}`)
    const otherStreamer = await spawnFake(streamerMarker(other))
    rec('sim', tmux, { processor_pid: streamer.pid, processor_identity: captureIdentity(streamer.pid) })
    registry.removeActiveSession('sim', { silent: true })
    await sleep(400)
    expect(alive(streamer.pid)).toBe(false)
    expect(alive(suffix.pid)).toBe(true)
    expect(alive(prefix.pid)).toBe(true)
    expect(alive(otherStreamer.pid)).toBe(true)
  })

  it('a record pointing at another session’s streamer (right pid + start time, wrong marker) leaves it alive', async () => {
    const tmux = `lgpr-wrong-${process.pid}`
    const otherStreamer = await spawnFake(streamerMarker(`lgpr-wrong-other-${process.pid}`))
    rec('wrong', tmux, { processor_pid: otherStreamer.pid, processor_identity: captureIdentity(otherStreamer.pid) })
    registry.removeActiveSession('wrong', { silent: true })
    await sleep(400)
    expect(alive(otherStreamer.pid)).toBe(true)
  })
  // pid reuse (record's start time ≠ the live process's) is covered by killRecordedProcess
  // 'pid reuse: start time differs → mismatch, process untouched' — removeActiveSession passes
  // session.processor_identity straight to killRecordedProcess.
})
