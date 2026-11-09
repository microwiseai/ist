/**
 * MessageDeliverer — imessenger exit-code handling with a FAKE imessenger
 * script (real spawn, no mocks): 0 delivered, 5/6 retried with backoff, other
 * codes / missing binary fail at once, give-up drops the backlog, identical
 * messages are not queued twice, one send in flight per target.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MessageDeliverer, sendMessage, defaultDeliverer, versionAtLeast, parseVersion, parseCliVersion, DEFAULT_SEND_TIMEOUT_MS, buildMessengerEnv, type SendAttempt } from '../messenger.js'

const FAKE = `#!/bin/bash
# fake imessenger: argv = send <target> <message>; exit codes popped from $FAKE_IMSG_DIR/codes (last one sticks)
d="$FAKE_IMSG_DIR"
if [ "$1" = "--version" ]; then
  [ -f "$d/noversion" ] && exit 1
  echo "cli v$(cat "$d/version" 2>/dev/null || echo 0.5.0)"; exit 0
fi
printf '%s\\t%s\\n' "$2" "$3" >> "$d/calls.log"
printf '%s\\t%s\\n' "\${IST_MESSENGER_FROM-<unset>}" "\${IST_MESSENGER_CALLER-<unset>}" >> "$d/env.log"
if [ -f "$d/grandchild" ]; then sleep 30 & echo $! > "$d/gc.pid"; fi
[ -f "$d/sleep" ] && sleep "$(cat "$d/sleep")"
code=$(head -n1 "$d/codes" 2>/dev/null); [ -z "$code" ] && code=0
if [ "$(wc -l < "$d/codes")" -gt 1 ]; then tail -n +2 "$d/codes" > "$d/codes.tmp"; mv "$d/codes.tmp" "$d/codes"; fi
[ "$code" != 0 ] && echo "fake stderr $code" >&2
exit "$code"
`

let dir: string
let bin: string
let logs: string[]

function codes(...c: number[]): void {
  writeFileSync(join(dir, 'codes'), c.join('\n') + '\n')
}
function calls(): string[][] {
  const f = join(dir, 'calls.log')
  return existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map((l) => l.split('\t')) : []
}
type DelivererOpts = NonNullable<ConstructorParameters<typeof MessageDeliverer>[0]>
/**
 * Test deliverer: the per-target min gap (DEFAULT_MIN_GAP_MS = 1.5 s of REAL
 * waiting between two sends) is off unless a test passes `minGapMs` itself.
 * The gap logic has its own fake-clock tests ('stale-esc 1003 (B1/B2)' below);
 * everywhere else it only added wall time (30 s test-time rule).
 */
function mkDeliverer(opts: DelivererOpts = {}): MessageDeliverer {
  return new MessageDeliverer('minGapMs' in opts ? opts : { minGapMs: 0, ...opts })
}
function deliverer(extra: Partial<DelivererOpts> = {}): MessageDeliverer {
  return mkDeliverer({ command: bin, backoffMs: [10, 20, 30], log: (m) => logs.push(m), ...extra })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-imsg-'))
  bin = join(dir, 'imessenger')
  writeFileSync(bin, FAKE)
  chmodSync(bin, 0o755)
  process.env.FAKE_IMSG_DIR = dir
  logs = []
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.FAKE_IMSG_DIR
})

describe('MessageDeliverer with a fake imessenger', () => {
  it('exit 0 → delivered on the first attempt, argv passed verbatim (no shell escaping)', async () => {
    codes(0)
    const msg = '[smon] ESCALATE w1 bash:execute reason=x target=echo "hi" $HOME \\n'
    const r = await deliverer().send('mgr', msg)
    expect(r).toEqual({ status: 'delivered', attempts: 1 })
    expect(calls()).toEqual([['mgr', msg]])
  })

  it('exit 5 (REJECTED_WAITING) is held and re-sent until delivered', async () => {
    codes(5, 5, 0)
    const r = await deliverer().send('mgr', 'hello')
    expect(r).toEqual({ status: 'delivered', attempts: 3 })
    expect(calls()).toHaveLength(3)
    expect(logs.filter((l) => l.startsWith('[DELIVER-HOLD] mgr') && l.includes('exit 5 REJECTED_WAITING'))).toHaveLength(1)
    expect(logs.some((l) => l.includes('delivered on attempt 3 after 2 hold(s)'))).toBe(true)
  })

  it('exit 6 (BUSY) is retried, not treated as success', async () => {
    codes(6, 0)
    const r = await deliverer().send('mgr', 'hello')
    expect(r).toEqual({ status: 'delivered', attempts: 2 })
    expect(logs.some((l) => l.includes('exit 6 BUSY'))).toBe(true)
  })

  it('persistent 6 → gives up after the backoff schedule, logs DELIVER-FAILED, drops the backlog', async () => {
    codes(6)
    const d = deliverer()
    const first = d.send('mgr', 'first')
    const second = d.send('mgr', 'second')
    expect(await first).toMatchObject({ status: 'failed', attempts: 4, exitCode: 6 })
    expect(await second).toEqual({ status: 'dropped', reason: 'target-unreachable' })
    expect(calls().map((c) => c[1])).toEqual(['first', 'first', 'first', 'first'])
    expect(logs.some((l) => l.startsWith('[DELIVER-FAILED] mgr: NOT delivered') && l.includes('gave up after 4 attempts'))).toBe(true)
    expect(logs.some((l) => l.includes('dropped pending message (target unreachable): second'))).toBe(true)
    expect(d.backlog('mgr')).toBe(0)
  })

  it('other exit code (1) fails at once without retry and does not drop the backlog', async () => {
    codes(1, 0)
    const d = deliverer()
    const a = d.send('mgr', 'a')
    const b = d.send('mgr', 'b')
    expect(await a).toMatchObject({ status: 'failed', attempts: 1, exitCode: 1 })
    expect(await b).toEqual({ status: 'delivered', attempts: 1 })
    expect(logs.some((l) => l.includes('[DELIVER-FAILED] mgr') && l.includes('exit 1 (fake stderr 1)'))).toBe(true)
  })

  it('missing binary → failed (exitCode null), logged, no retry', async () => {
    const d = mkDeliverer({ command: join(dir, 'nope'), backoffMs: [10], log: (m) => logs.push(m) })
    const r = await d.send('mgr', 'x')
    expect(r).toMatchObject({ status: 'failed', attempts: 1, exitCode: null })
    expect(logs.some((l) => l.includes('[DELIVER-FAILED]') && l.includes('ENOENT'))).toBe(true)
  })

  it('identical message while one is retrying is not queued again (same promise, one retry chain)', async () => {
    codes(5, 5, 0)
    const d = deliverer()
    const p1 = d.send('mgr', 'same')
    const p2 = d.send('mgr', 'same')
    expect(p2).toBe(p1)
    await d.idle()
    expect(calls().map((c) => c[1])).toEqual(['same', 'same', 'same'])
    expect(logs.some((l) => l.includes('identical message already queued'))).toBe(true)
  })

  it('hang kill reaches the whole process group (no orphaned grandchild)', async () => {
    codes(0)
    writeFileSync(join(dir, 'sleep'), '5')
    writeFileSync(join(dir, 'grandchild'), '')
    const r = await deliverer({ sendTimeoutMs: 300 }).send('mgr', 'x')
    expect(r).toMatchObject({ status: 'failed', exitCode: null })
    const gc = Number(readFileSync(join(dir, 'gc.pid'), 'utf-8').trim())
    expect(gc).toBeGreaterThan(0)
    await new Promise((res) => setTimeout(res, 100))
    let alive = true
    try { process.kill(gc, 0) } catch { alive = false }
    expect(alive).toBe(false)
  })

  it('hung imessenger is killed after sendTimeoutMs → failed', async () => {
    codes(0)
    writeFileSync(join(dir, 'sleep'), '5')
    const r = await deliverer({ sendTimeoutMs: 200 }).send('mgr', 'x')
    expect(r).toMatchObject({ status: 'failed', exitCode: null })
    expect(logs.some((l) => l.includes('timed out after 200ms'))).toBe(true)
  })
})

describe('0.4.4 (messenger-cli 0.7.0): 30s safety timeout = uncertain, exit 3 not retried, env', () => {
  function envLog(): string[][] {
    const f = join(dir, 'env.log')
    return existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map((l) => l.split('\t')) : []
  }
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    for (const k of ['IST_MESSENGER_FROM', 'IST_MESSENGER_CALLER']) { saved[k] = process.env[k]; delete process.env[k] }
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  })

  it('default send timeout is the 30s safety net and is passed to runSend', async () => {
    expect(DEFAULT_SEND_TIMEOUT_MS).toBe(30000)
    let seen = -1
    const d = new MessageDeliverer({ minGapMs: 0, probeVersion: async () => 'cli v0.7.0', log: () => {}, runSend: async (_c, _t, _m, timeoutMs) => { seen = timeoutMs; return { exitCode: 0 } } })
    await d.send('mgr', 'x')
    expect(seen).toBe(30000)
  })

  it('timeout (fake imessenger killed) → uncertain, NOT retried, logged', async () => {
    codes(0)
    writeFileSync(join(dir, 'sleep'), '5')
    const r = await deliverer({ sendTimeoutMs: 200 }).send('mgr', 'a')
    expect(r).toMatchObject({ status: 'failed', attempts: 1, exitCode: null, uncertain: true })
    expect(calls().map((c) => c[1])).toEqual(['a'])
    expect(logs.some((l) => l.startsWith('[DELIVER-UNCERTAIN] mgr') && l.includes('NOT retried'))).toBe(true)
  })

  it('timeout via the runSend seam is never retried even with a retry budget; backlog kept', async () => {
    const sent: string[] = []
    const d = mkDeliverer({
      probeVersion: async () => 'cli v0.7.0', backoffMs: [1, 1, 1], log: (m) => logs.push(m),
      runSend: async (_c, _t, m) => { sent.push(m); return sent.length === 1 ? { exitCode: null, error: 'timed out after 30000ms', timedOut: true } : { exitCode: 0 } },
    })
    const a = d.send('mgr', 'a')
    const b = d.send('mgr', 'b')
    expect(await a).toMatchObject({ status: 'failed', attempts: 1, uncertain: true })
    expect(await b).toEqual({ status: 'delivered', attempts: 1 })
    expect(sent).toEqual(['a', 'b'])
  })

  it('exit 3 NOT_DELIVERED (0.7.0) → failed, not retried, stderr reason logged, backlog kept', async () => {
    writeFileSync(join(dir, 'version'), '0.7.0')
    codes(3, 0)
    const d = deliverer()
    const a = d.send('mgr', 'a')
    const b = d.send('mgr', 'b')
    expect(await a).toMatchObject({ status: 'failed', attempts: 1, exitCode: 3 })
    expect(await b).toEqual({ status: 'delivered', attempts: 1 })
    expect(calls().map((c) => c[1])).toEqual(['a', 'b'])
    expect(logs.some((l) => l.startsWith('[DELIVER-FAILED] mgr') && l.includes('exit 3 NOT_DELIVERED') && l.includes('fake stderr 3'))).toBe(true)
  })

  it('exit 1 → failed with the stderr reason, not retried', async () => {
    writeFileSync(join(dir, 'version'), '0.7.0')
    codes(1, 0)
    expect(await deliverer().send('mgr', 'a')).toMatchObject({ status: 'failed', attempts: 1, exitCode: 1 })
    expect(calls()).toHaveLength(1)
    expect(logs.some((l) => l.includes('[DELIVER-FAILED] mgr') && l.includes('fake stderr 1'))).toBe(true)
  })

  it('env: inherits process.env IST_MESSENGER_FROM/CALLER; CALLER is not invented when absent', async () => {
    codes(0)
    process.env.IST_MESSENGER_FROM = 'smon:mgr'
    await deliverer().send('mgr', 'a')
    delete process.env.IST_MESSENGER_FROM
    process.env.IST_MESSENGER_CALLER = 'smon-cli'
    await deliverer().send('mgr', 'b')
    expect(envLog()).toEqual([['smon:mgr', '<unset>'], ['<unset>', 'smon-cli']])
  })

  it('env: messengerFrom option overrides inherited IST_MESSENGER_FROM, keeps CALLER', async () => {
    codes(0)
    process.env.IST_MESSENGER_FROM = 'inherited'
    process.env.IST_MESSENGER_CALLER = 'smon-cli'
    await deliverer({ messengerFrom: 'smon:override' }).send('mgr', 'a')
    expect(envLog()).toEqual([['smon:override', 'smon-cli']])
  })

  it('buildMessengerEnv: blank messengerFrom → inherit; does not mutate base', () => {
    const base = { IST_MESSENGER_FROM: 'x', PATH: '/bin' }
    expect(buildMessengerEnv(base, '  ')).toEqual(base)
    expect(buildMessengerEnv(base, ' y ')).toEqual({ IST_MESSENGER_FROM: 'y', PATH: '/bin' })
    expect(base.IST_MESSENGER_FROM).toBe('x')
    expect(buildMessengerEnv({}).IST_MESSENGER_CALLER).toBeUndefined()
  })
})

describe('version guard (qa5 HIGH): retry only with messenger-cli ≥ 0.5.0', () => {
  it('parses and compares versions', () => {
    expect(parseVersion('cli v0.3.7')).toEqual([0, 3, 7])
    expect(parseVersion('garbage')).toBeNull()
    expect(versionAtLeast('cli v0.5.0', '0.5.0')).toBe(true)
    expect(versionAtLeast('0.10.0', '0.5.0')).toBe(true)
    expect(versionAtLeast('1.0.0', '0.5.0')).toBe(true)
    expect(versionAtLeast('cli v0.4.9', '0.5.0')).toBe(false)
    expect(versionAtLeast(null, '0.5.0')).toBe(false)
  })

  it('0.3.7: exit 6 → ONE attempt, not delivered, backlog kept, warning logged once', async () => {
    writeFileSync(join(dir, 'version'), '0.3.7')
    codes(6, 0)
    const d = deliverer()
    const a = d.send('mgr', 'a')
    const b = d.send('mgr', 'b')
    expect(await a).toMatchObject({ status: 'failed', attempts: 1, exitCode: 6 })
    expect(await b).toEqual({ status: 'delivered', attempts: 1 }) // not dropped: no backoff window was spent
    expect(calls().map((c) => c[1])).toEqual(['a', 'b'])
    expect(logs.filter((l) => l.startsWith('[DELIVER-WARN]'))).toHaveLength(1)
    expect(logs.some((l) => l.includes("'cli v0.3.7' < 0.5.0: exit 5/6 retry DISABLED"))).toBe(true)
    expect(logs.some((l) => l.includes('[DELIVER-FAILED] mgr') && l.includes('no retry (imessenger < 0.5.0)'))).toBe(true)
  })

  it('qa LOW: only a "cli v" / messenger-cli line counts — "node v22.19.0" is NOT a version (retry stays off)', async () => {
    expect(parseCliVersion('cli v0.5.0')).toBe('0.5.0')
    expect(parseCliVersion('@ist/messenger-cli 0.5.2')).toBe('0.5.2')
    expect(parseCliVersion('messenger-cli@0.6.0')).toBe('0.6.0')
    expect(parseCliVersion('node v22.19.0')).toBeNull()
    expect(parseCliVersion('node v22.19.0\ncli v0.3.7')).toBe('0.3.7')
    expect(parseCliVersion('0.5.0')).toBeNull()
    let sends = 0
    const d = mkDeliverer({
      runSend: async () => (++sends === 1 ? { exitCode: 6 } : { exitCode: 0 }),
      probeVersion: async () => 'node v22.19.0',
      backoffMs: [1],
      log: (m) => logs.push(m),
    })
    expect(await d.send('mgr', 'x')).toMatchObject({ status: 'failed', attempts: 1, exitCode: 6 })
    expect(logs.some((l) => l.startsWith('[DELIVER-WARN]'))).toBe(true)
  })

  it.each([
    ['imessenger v0.5.0', true],   // npm bin link
    ['cli v0.5.0', true],          // ~/.ist/usage shim
    ['imessenger v0.3.7', false],
    ['node v22.19.0', false],      // other name → unknown
  ])('version output %j → retry %s', async (out, retry) => {
    expect(parseCliVersion('imessenger v0.5.0')).toBe('0.5.0')
    expect(parseCliVersion('node v22.19.0')).toBeNull()
    let sends = 0
    const d = mkDeliverer({
      runSend: async () => (++sends === 1 ? { exitCode: 6 } : { exitCode: 0 }),
      probeVersion: async () => out,
      backoffMs: [1],
      log: (m) => logs.push(m),
    })
    const r = await d.send('mgr', 'x')
    expect(r.status).toBe(retry ? 'delivered' : 'failed')
    expect(sends).toBe(retry ? 2 : 1)
    expect(logs.some((l) => l.startsWith('[DELIVER-WARN]'))).toBe(!retry)
  })

  it('unknown version (--version fails) → treated as old: no retry', async () => {
    writeFileSync(join(dir, 'noversion'), '')
    codes(5, 0)
    const r = await deliverer().send('mgr', 'x')
    expect(r).toMatchObject({ status: 'failed', attempts: 1, exitCode: 5 })
    expect(logs.some((l) => l.includes('(version unknown) < 0.5.0'))).toBe(true)
  })

  it('0.5.1 → retries enabled, no warning', async () => {
    writeFileSync(join(dir, 'version'), '0.5.1')
    codes(6, 0)
    expect(await deliverer().send('mgr', 'x')).toEqual({ status: 'delivered', attempts: 2 })
    expect(logs.some((l) => l.startsWith('[DELIVER-WARN]'))).toBe(false)
  })

  it('version is probed once per command (cached)', async () => {
    let probes = 0
    const d = mkDeliverer({
      runSend: async () => ({ exitCode: 0 }),
      probeVersion: async () => { probes++; return 'cli v0.5.0' },
      log: () => {},
    })
    await Promise.all([d.send('a', '1'), d.send('b', '2'), d.send('a', '3')])
    expect(probes).toBe(1)
  })
})

describe('stale-esc F2: isCurrent re-checked before every attempt', () => {
  it('exit 5 (manager dialog open), then the prompt is answered → NOT delivered, dropped stale', async () => {
    let current = true
    const sent: string[] = []
    let n = 0
    const d = mkDeliverer({
      runSend: async (_c, _t, msg) => {
        sent.push(msg)
        if (++n === 1) { current = false; return { exitCode: 5 } } // worker prompt closes meanwhile
        return { exitCode: 0 }
      },
      probeVersion: async () => 'cli v0.5.0',
      backoffMs: [1, 1],
      log: (m) => logs.push(m),
    })
    const r = await d.send('mgr', 'ESCALATE w1', undefined, { isCurrent: () => current })
    expect(r).toEqual({ status: 'dropped', reason: 'stale' })
    expect(sent).toHaveLength(1)
    expect(logs.some((l) => l.includes('dropped stale message'))).toBe(true)
  })

  it('still current → retried and delivered; > 10s late carries "(queued Ns ago)"', async () => {
    let clock = 0
    const sent: string[] = []
    const d = mkDeliverer({
      runSend: async (_c, _t, msg) => { sent.push(msg); return { exitCode: sent.length < 3 ? 5 : 0 } },
      probeVersion: async () => 'cli v0.5.0',
      backoffMs: [4000, 8000],
      sleep: async (ms) => { clock += ms },
      now: () => clock,
      log: (m) => logs.push(m),
    })
    expect(await d.send('mgr', 'ESC', undefined, { isCurrent: () => true })).toEqual({ status: 'delivered', attempts: 3 })
    expect(sent).toEqual(['ESC', 'ESC', 'ESC (queued 12s ago)'])
  })

  it('a pending message that went stale while queued behind another is dropped before its first attempt', async () => {
    let current = true
    const sent: string[] = []
    const d = mkDeliverer({
      runSend: async (_c, _t, msg) => { sent.push(msg); current = false; return { exitCode: 0 } },
      probeVersion: async () => 'cli v0.5.0',
      log: (m) => logs.push(m),
    })
    const a = d.send('mgr', 'first')
    const b = d.send('mgr', 'second', undefined, { isCurrent: () => current })
    expect(await a).toMatchObject({ status: 'delivered' })
    expect(await b).toEqual({ status: 'dropped', reason: 'stale' })
    expect(sent).toEqual(['first'])
  })

  it('QA 1002 MED2: onOutcome reports the FINAL outcome (delivered / failed / stale); callback errors are swallowed', async () => {
    const seen: string[] = []
    const mk = (codes: number[]) => {
      let n = 0
      return mkDeliverer({
        runSend: async () => ({ exitCode: codes[Math.min(n++, codes.length - 1)] }),
        probeVersion: async () => 'cli v0.5.0',
        backoffMs: [1],
        log: () => {},
      })
    }
    await mk([5, 0]).send('m', 'a', undefined, { onOutcome: (o) => seen.push(o.status) })
    await mk([6, 6]).send('m', 'b', undefined, { onOutcome: (o) => seen.push(o.status) })
    await mk([0]).send('m', 'c', undefined, { isCurrent: () => false, onOutcome: (o) => seen.push(`${o.status}:${'reason' in o ? o.reason : ''}`) })
    const r = await mk([0]).send('m', 'd', undefined, { onOutcome: () => { throw new Error('cb bug') } })
    await new Promise((res) => setTimeout(res, 0))
    expect(seen).toEqual(['delivered', 'failed', 'dropped:stale'])
    expect(r.status).toBe('delivered')
  })

  it('isCurrent that throws counts as current (never lose a message to a bug)', async () => {
    const d = mkDeliverer({
      runSend: async () => ({ exitCode: 0 }),
      probeVersion: async () => 'cli v0.5.0',
      log: () => {},
    })
    expect(await d.send('mgr', 'x', undefined, { isCurrent: () => { throw new Error('boom') } })).toMatchObject({ status: 'delivered' })
  })
})

describe('FP 1001 (g): exit 5 with retry off → throttled re-probe', () => {
  function setup(versions: string[], sendCodes: number[]) {
    let probes = 0
    let sends = 0
    let clock = 1_000_000
    const d = mkDeliverer({
      runSend: async () => ({ exitCode: sendCodes[Math.min(sends++, sendCodes.length - 1)] }),
      probeVersion: async () => versions[Math.min(probes++, versions.length - 1)],
      backoffMs: [1, 1, 1],
      log: (m) => logs.push(m),
      now: () => clock,
    })
    return { d, probes: () => probes, sends: () => sends, tick: (ms: number) => { clock += ms } }
  }

  it('upgraded since the cached probe → re-probe ≥0.5.0 → backoff retry, delivered', async () => {
    const s = setup(['cli v0.4.0', 'cli v0.5.0'], [5, 5, 0])
    const r = await s.d.send('mgr', 'x')
    expect(r).toEqual({ status: 'delivered', attempts: 3 })
    expect(s.probes()).toBe(2)
    expect(logs.some((l) => l.includes('retry ENABLED'))).toBe(true)
    // the WARN is not repeated by the re-probe
    expect(logs.filter((l) => l.startsWith('[DELIVER-WARN]')).length).toBe(1)
  })

  it('still old → no retry; second exit 5 within 60s does NOT re-probe; after 60s it does', async () => {
    const s = setup(['cli v0.4.0'], [5])
    expect(await s.d.send('mgr', 'a')).toMatchObject({ status: 'failed', attempts: 1, exitCode: 5 })
    expect(s.probes()).toBe(2)
    s.tick(30_000)
    await s.d.send('mgr', 'b')
    expect(s.probes()).toBe(2)
    s.tick(31_000)
    await s.d.send('mgr', 'c')
    expect(s.probes()).toBe(3)
  })

  it('exit 6 / other codes with retry off → no re-probe', async () => {
    const s = setup(['cli v0.4.0'], [6])
    await s.d.send('mgr', 'a')
    expect(s.probes()).toBe(1)
  })

  it('retry already on → exit 5 never re-probes', async () => {
    const s = setup(['cli v0.5.0'], [5, 0])
    expect(await s.d.send('mgr', 'a')).toEqual({ status: 'delivered', attempts: 2 })
    expect(s.probes()).toBe(1)
  })
})

describe('MessageDeliverer queueing (send seam)', () => {
  const v050 = async (): Promise<string> => 'cli v0.5.0'

  it('dedup key: same key with a different screen path is not queued again (qa5 LOW)', async () => {
    let n = 0
    const d = mkDeliverer({
      runSend: async () => { n++; await new Promise((r) => setTimeout(r, 5)); return { exitCode: 0 } },
      probeVersion: v050,
      log: (m) => logs.push(m),
    })
    const p1 = d.send('mgr', 'ESCALATE w1 screen=/x/1.txt', 'ESCALATE w1 screen=<screen>')
    expect(d.isQueued('mgr', 'ESCALATE w1 screen=<screen>')).toBe(true)
    const p2 = d.send('mgr', 'ESCALATE w1 screen=/x/2.txt', 'ESCALATE w1 screen=<screen>')
    expect(p2).toBe(p1)
    await d.idle()
    expect(n).toBe(1)
    expect(d.isQueued('mgr', 'ESCALATE w1 screen=<screen>')).toBe(false)
  })

  function seam(script: (target: string, msg: string) => number) {
    let concurrent = 0
    let maxConcurrent = 0
    const seen: string[] = []
    const runSend = async (_c: string, target: string, msg: string): Promise<SendAttempt> => {
      concurrent++
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      seen.push(`${target}:${msg}`)
      await new Promise((r) => setTimeout(r, 5))
      concurrent--
      return { exitCode: script(target, msg) }
    }
    return { runSend, seen, max: () => maxConcurrent }
  }

  it('at most one send in flight per target; messages delivered in order', async () => {
    const s = seam(() => 0)
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, backoffMs: [1], log: (m) => logs.push(m) })
    await Promise.all(['a', 'b', 'c'].map((m) => d.send('mgr', m)))
    expect(s.seen).toEqual(['mgr:a', 'mgr:b', 'mgr:c'])
    expect(s.max()).toBe(1)
  })

  it('different targets are independent (a stuck target does not block another)', async () => {
    const s = seam((t) => (t === 'stuck' ? 6 : 0))
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, backoffMs: [50, 50], log: (m) => logs.push(m) })
    const stuck = d.send('stuck', 'x')
    const ok = await d.send('ok', 'y')
    expect(ok.status).toBe('delivered')
    expect(d.backlog('stuck')).toBe(1) // still retrying
    expect((await stuck).status).toBe('failed')
  })

  it('1009: rejected N times then accepted → delivered exactly once, onOutcome delivered once, queue order kept', async () => {
    let n = 0
    const s = seam((_t, msg) => (msg === 'a' && n++ < 4 ? 5 : 0))
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, backoffMs: [1, 2], minGapMs: 0, log: (m) => logs.push(m) })
    const outcomes: string[] = []
    const pa = d.send('mgr', 'a', undefined, { onOutcome: (o) => outcomes.push(`a:${o.status}`) })
    const pb = d.send('mgr', 'b')
    const pa2 = d.send('mgr', 'a') // merged into the held job
    expect(pa2).toBe(pa)
    expect(await pa).toEqual({ status: 'delivered', attempts: 5 })
    expect((await pb).status).toBe('delivered')
    await new Promise((r) => setTimeout(r, 0))
    expect(outcomes).toEqual(['a:delivered'])
    expect(s.seen).toEqual(['mgr:a', 'mgr:a', 'mgr:a', 'mgr:a', 'mgr:a', 'mgr:b'])
    expect(logs.some((l) => l.includes('DELIVER-FAILED'))).toBe(false)
  })

  it('1009: persistent exit 5 → never gives up (held past the whole backoff budget), backlog kept', async () => {
    let open = true
    const s = seam(() => (open ? 5 : 0))
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, backoffMs: [1, 2], minGapMs: 0, holdMaxBackoffMs: 2, log: (m) => logs.push(m) })
    let settled = false
    const pa = d.send('mgr', 'a').then((o) => { settled = true; return o })
    const pb = d.send('mgr', 'b')
    while (s.seen.length < 15) await new Promise((r) => setTimeout(r, 5)) // far past 2 retries
    expect(settled).toBe(false)
    expect(d.backlog('mgr')).toBe(2)
    expect(logs.some((l) => l.includes('DELIVER-FAILED') || l.includes('dropped'))).toBe(false)
    open = false // dialog closed
    expect((await pa).status).toBe('delivered')
    expect((await pb).status).toBe('delivered')
  })

  it('1009: other failure codes keep the finite retry (exit 1 at once, exit 6 bounded)', async () => {
    const s = seam((_t, msg) => (msg === 'x' ? 1 : 6))
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, backoffMs: [1, 1], minGapMs: 0, log: (m) => logs.push(m) })
    expect(await d.send('mgr', 'x')).toMatchObject({ status: 'failed', attempts: 1, exitCode: 1 })
    expect(await d.send('mgr', 'y')).toMatchObject({ status: 'failed', attempts: 3, exitCode: 6 })
  })

  it('backlog is capped: oldest pending message dropped and logged', async () => {
    const s = seam(() => 0)
    const d = mkDeliverer({ runSend: s.runSend, probeVersion: v050, maxPending: 2, log: (m) => logs.push(m) })
    const ps = ['m1', 'm2', 'm3', 'm4'].map((m) => d.send('mgr', m))
    const out = await Promise.all(ps)
    // m1 in flight; m2,m3 pending; m4 pushes out m2
    expect(out.map((o) => o.status)).toEqual(['delivered', 'dropped', 'delivered', 'delivered'])
    expect(s.seen).toEqual(['mgr:m1', 'mgr:m3', 'mgr:m4'])
    expect(logs.some((l) => l.includes('backlog full (2) — dropped oldest pending message: m2'))).toBe(true)
  })

  it('the default backoff schedule spans about 2 minutes', async () => {
    const { DEFAULT_BACKOFF_MS } = await import('../messenger.js')
    const total = DEFAULT_BACKOFF_MS.reduce((a, b) => a + b, 0)
    expect(DEFAULT_BACKOFF_MS.slice(0, 4)).toEqual([2000, 4000, 8000, 15000])
    expect(total).toBeGreaterThanOrEqual(100_000)
    expect(total).toBeLessThanOrEqual(130_000)
  })
})

describe('sendMessage (legacy entry point)', () => {
  it('returns true (= queued for delivery) without blocking and delivers through the default deliverer', async () => {
    codes(6, 0)
    process.env.SMON_IMESSENGER_BIN = bin
    defaultDeliverer.setLogger((m) => logs.push(m))
    try {
      expect(sendMessage('mgr', 'legacy')).toBe(true)
      expect(defaultDeliverer.backlog('mgr')).toBe(1) // returned while still in flight (non-blocking)
      await defaultDeliverer.idle()
      expect(calls().map((c) => c[1])).toEqual(['legacy', 'legacy'])
      expect(logs.some((l) => l.includes('delivered on attempt 2'))).toBe(true)
    } finally {
      delete process.env.SMON_IMESSENGER_BIN
    }
  })
})

describe('stale-esc 1003 (B1/B2): per-attempt result log + min gap per target', () => {
  function seamed(results: SendAttempt[], minGapMs?: number) {
    let t = 0
    const sends: Array<{ target: string; at: number }> = []
    const sleeps: number[] = []
    const d = mkDeliverer({
      command: 'imsg',
      backoffMs: [10],
      log: (m) => logs.push(m),
      minGapMs,
      now: () => t,
      sleep: async (ms) => { sleeps.push(ms); t += ms },
      probeVersion: async () => 'cli v0.5.0',
      runSend: async (_c, target) => { sends.push({ target, at: t }); t += 100; return results.shift() ?? { exitCode: 0 } },
    })
    return { d, sends, sleeps }
  }

  it('every attempt logs its result: exit 0 delivered with timing, retryable failure with exit code + stderr', async () => {
    const { d } = seamed([{ exitCode: 6, error: 'target busy' }, { exitCode: 0 }])
    expect(await d.send('mgr', 'hello')).toEqual({ status: 'delivered', attempts: 2 })
    expect(logs.some((l) => /^\[DELIVER\] mgr: attempt 1 → exit 6 BUSY .*\(100ms\) — retry 1\/1/.test(l))).toBe(true)
    expect(logs.some((l) => /^\[DELIVER\] mgr: attempt 2 → exit 0 delivered \(100ms\) — delivered on attempt 2: hello$/.test(l))).toBe(true)
  })

  it('first-attempt success is logged too (no more bare "queued for delivery")', async () => {
    const { d } = seamed([{ exitCode: 0, error: 'warn: x' }])
    await d.send('mgr', 'one')
    expect(logs).toContain('[DELIVER] mgr: attempt 1 → exit 0 delivered (100ms, stderr: warn: x): one')
  })

  it('two messages to the same target in the same instant are sent serially, ≥ minGap apart', async () => {
    const { d, sends } = seamed([], 1500)
    await Promise.all([d.send('mgr', 'a'), d.send('mgr', 'b')])
    expect(sends).toHaveLength(2)
    expect(sends[1].at - sends[0].at).toBeGreaterThanOrEqual(1500)
  })

  it('the gap is per target and can be disabled', async () => {
    const { d, sleeps } = seamed([], 1500)
    await Promise.all([d.send('m1', 'a'), d.send('m2', 'b')])
    expect(sleeps).toEqual([])
    const z = seamed([], 0)
    await Promise.all([z.d.send('mgr', 'a'), z.d.send('mgr', 'b')])
    expect(z.sleeps).toEqual([])
  })
})

describe('QA 1003 LOW: the per-target gap is waited BEFORE the isCurrent check', () => {
  it('a message that went stale during the gap is dropped, not sent', async () => {
    let t = 0
    let current = true
    const sent: string[] = []
    const d = mkDeliverer({
      command: 'imsg', backoffMs: [10], log: (m) => logs.push(m), minGapMs: 1500,
      now: () => t,
      sleep: async (ms) => { t += ms; current = false }, // the prompt is answered while we wait
      probeVersion: async () => 'cli v0.5.0',
      runSend: async (_c, _t, m) => { sent.push(m); t += 100; return { exitCode: 0 } },
    })
    await d.send('mgr', 'first')
    const o = await d.send('mgr', 'second', 'second', { isCurrent: () => current })
    expect(o).toEqual({ status: 'dropped', reason: 'stale' })
    expect(sent).toEqual(['first'])
  })
})
