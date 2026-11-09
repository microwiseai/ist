/**
 * Concurrent stress test for tmux named-buffer fix
 *
 * Spawns N worker processes that simultaneously send messages
 * to separate tmux sessions via pasteText + sendEnter.
 * Verifies all messages arrive by capturing pane content.
 *
 * Usage:
 *   npx tsx tests/concurrent-stress.ts
 */

import { execSync, spawn } from 'child_process'
import { writeFileSync, unlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// ── Config ──────────────────────────────────────────────────────
const NUM_PROCS = 5
const MSGS_PER_PROC = 10
const TOTAL = NUM_PROCS * MSGS_PER_PROC
const SESSION_PREFIX = 'stress-target'
const SETTLE_DELAY_MS = 3000

// ── Helpers ─────────────────────────────────────────────────────
function tmux(cmd: string): string {
  try {
    return execSync(`tmux ${cmd}`, { encoding: 'utf-8', timeout: 10000 }).trim()
  } catch {
    return ''
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

function createSessions(): string[] {
  const sessions: string[] = []
  for (let i = 1; i <= NUM_PROCS; i++) {
    const name = `${SESSION_PREFIX}-${i}`
    try { execSync(`tmux kill-session -t ${name} 2>/dev/null`) } catch { /* ok */ }
    execSync(`tmux new-session -d -s ${name} -x 200 -y 50 cat`)
    sessions.push(name)
  }
  return sessions
}

function killSessions(sessions: string[]) {
  for (const s of sessions) {
    try { execSync(`tmux kill-session -t ${s} 2>/dev/null`) } catch { /* ok */ }
  }
}

/**
 * Generate a standalone worker JS file that uses dist/tmux.js directly.
 * This avoids tsx/ts-node dependency issues in child processes.
 */
function createWorkerScript(): string {
  const workerPath = join(tmpdir(), `stress-worker-${Date.now()}.mjs`)
  const distPath = join(__dirname, '..', 'dist', 'tmux.js')

  const code = `
import { pasteText, sendEnter, sleep } from '${distPath}';

const session = process.argv[2];
const count = parseInt(process.argv[3], 10);
const procId = parseInt(process.argv[4], 10);

async function run() {
  for (let i = 1; i <= count; i++) {
    const msgId = 'proc-' + procId + '-msg-' + i + '-' + Date.now();
    try {
      await pasteText(session, msgId);
      await sleep(50);
      await sendEnter(session);
      await sleep(30);
    } catch (err) {
      console.error('[worker-' + procId + '] SEND ERROR msg ' + i + ': ' + err);
    }
  }
}

run().then(() => process.exit(0)).catch((err) => {
  console.error('Worker ' + procId + ' fatal:', err);
  process.exit(1);
});
`
  writeFileSync(workerPath, code)
  return workerPath
}

function spawnWorker(
  scriptPath: string,
  session: string,
  count: number,
  procId: number
): Promise<{ procId: number; exitCode: number | null; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = ''
    const child = spawn('node', [scriptPath, session, String(count), String(procId)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
    child.on('exit', (code) => {
      resolve({ procId, exitCode: code, stderr: stderr.trim() })
    })
    child.on('error', (err) => {
      resolve({ procId, exitCode: 1, stderr: err.message })
    })
  })
}

function captureAndCount(sessions: string[]) {
  const perProc: { session: string; expected: number; received: number; missing: string[] }[] = []
  let totalReceived = 0

  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i]
    const procId = i + 1
    const content = tmux(`capture-pane -t ${session} -p -S -500`)

    const missing: string[] = []
    let received = 0

    for (let m = 1; m <= MSGS_PER_PROC; m++) {
      const pattern = `proc-${procId}-msg-${m}-`
      if (content.includes(pattern)) {
        received++
      } else {
        missing.push(`msg-${m}`)
      }
    }

    totalReceived += received
    perProc.push({ session, expected: MSGS_PER_PROC, received, missing })
  }

  return { perProc, totalExpected: TOTAL, totalReceived }
}

// ── Main ────────────────────────────────────────────────────────
async function main() {
  console.log(`\n=== Concurrent Stress Test ===`)
  console.log(`Processes: ${NUM_PROCS}`)
  console.log(`Messages per process: ${MSGS_PER_PROC}`)
  console.log(`Total messages: ${TOTAL}\n`)

  // 1. Create sessions
  console.log('Creating tmux sessions...')
  const sessions = createSessions()
  await sleep(500)

  // 2. Create worker script and spawn all workers simultaneously
  const workerScript = createWorkerScript()
  console.log('Spawning worker processes...')

  const startTime = Date.now()
  const workerPromises = sessions.map((session, i) =>
    spawnWorker(workerScript, session, MSGS_PER_PROC, i + 1)
  )

  const workerResults = await Promise.all(workerPromises)
  const elapsed = Date.now() - startTime

  // Report worker exit status
  for (const wr of workerResults) {
    if (wr.exitCode !== 0) {
      console.error(`  Worker ${wr.procId} failed (exit ${wr.exitCode}): ${wr.stderr}`)
    }
  }
  console.log(`All workers finished in ${elapsed}ms`)

  // 3. Wait for tmux to settle
  console.log(`Waiting ${SETTLE_DELAY_MS}ms for tmux to settle...`)
  await sleep(SETTLE_DELAY_MS)

  // 4. Capture and count
  console.log('Capturing pane contents...\n')
  const result = captureAndCount(sessions)

  // 5. Report
  console.log('=== Results ===')
  for (const p of result.perProc) {
    const status = p.received === p.expected ? 'OK' : 'FAIL'
    console.log(`  ${p.session}: ${p.received}/${p.expected} [${status}]`)
    if (p.missing.length > 0) {
      console.log(`    Missing: ${p.missing.join(', ')}`)
    }
  }

  const failCount = result.totalExpected - result.totalReceived
  const failRate = ((failCount / result.totalExpected) * 100).toFixed(1)

  console.log(`\n  Total: ${result.totalReceived}/${result.totalExpected}`)
  console.log(`  Failed: ${failCount} (${failRate}%)`)
  console.log(`  Elapsed: ${elapsed}ms`)

  // 6. Cleanup
  console.log('\nCleaning up...')
  killSessions(sessions)
  try { unlinkSync(workerScript) } catch { /* ok */ }

  if (failCount > 0) {
    console.log(`\nFAIL: ${failCount} messages lost\n`)
    process.exit(1)
  } else {
    console.log(`\nPASS: All ${TOTAL} messages delivered\n`)
    process.exit(0)
  }
}

main()
