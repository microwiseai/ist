/**
 * isLive of the last turn must follow session liveness (0.2.0-beta.0):
 *   - running session  → unchanged (enriched, isLive: true)
 *   - ended session    → no isLive, even when the last turn has no assistant reply yet
 *
 * Runs against the built dist (npm run build first) with node:test. No real tmux, no real
 * ~/.ist: HOME is a mkdtemp dir and @ist/loggable-tail / @ist/loggable-sync are replaced in the
 * require cache by fakes, so liveness is controlled by the test.
 */
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loggable-turn-test-'))
const origHome = process.env.HOME
process.env.HOME = home // session-resolver reads HOME at import time

let tmuxAlive = false
const calls = { exists: 0, sync: 0 }
function fake(id, exports) {
  const resolved = require.resolve(id, { paths: [path.join(__dirname, '..')] })
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
}
fake('@ist/loggable-tail', {
  sessionExistsViaBackend: async (name) => {
    calls.exists++
    if (name === 'boom') throw new Error('backend down')
    return tmuxAlive
  },
})
fake('@ist/loggable-sync', {
  syncSession: () => {
    calls.sync++
    return { matched: false, newContent: '' }
  },
})

const turn = require('../dist/index.js')

const SID = '11111111-2222-3333-4444-555555555555'
function writeSession(name, lines, sid = SID) {
  const logDir = path.join(home, '.ist', 'logs', name)
  fs.mkdirSync(logDir, { recursive: true })
  fs.writeFileSync(path.join(logDir, 'metadata.json'), JSON.stringify({ name, claude_session_id: sid }))
  const proj = path.join(home, '.claude', 'projects', '-proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}
const user = (text, ts) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: text } })
const asst = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })

before(() => {
  // turn 1 answered, turn 2 unanswered (what an ended session at a permission prompt looks like)
  writeSession('s', [user('hi', 't1'), asst('hello'), user('run touch x', 't2')])
})
after(() => {
  process.env.HOME = origHome
  if (home.startsWith(os.tmpdir()) && path.basename(home).startsWith('loggable-turn-test-')) {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
beforeEach(() => {
  calls.exists = 0
  calls.sync = 0
})

test('ended: getTurn(-1) of an unanswered last turn is not LIVE', async () => {
  tmuxAlive = false
  const t = await turn.getTurn('s', -1)
  assert.equal(t.number, 2)
  assert.equal(t.userMessage, 'run touch x')
  assert.equal(t.assistantMessage, '')
  assert.equal(t.isLive, undefined)
  assert.equal('isLive' in t, false)
  assert.equal(calls.sync, 0)
})

test('ended: getTurns last / range — last turn not LIVE, earlier turns unchanged', async () => {
  tmuxAlive = false
  const byLast = await turn.getTurns('s', { last: 2 })
  assert.deepEqual(byLast.map((t) => t.isLive), [undefined, undefined])
  const byRange = await turn.getTurns('s', { from: 1, to: 2 })
  assert.equal(byRange[1].isLive, undefined)
  assert.equal(byRange[0].assistantMessage, 'hello')
})

test('running: last turn stays LIVE (enriched path unchanged)', async () => {
  tmuxAlive = true
  assert.equal((await turn.getTurn('s', -1)).isLive, true)
  assert.equal((await turn.getTurns('s', { last: 1 }))[0].isLive, true)
  assert.equal((await turn.getTurns('s', { from: 2, to: 2 }))[0].isLive, true)
  assert.ok(calls.sync >= 3)
})

test('non-last turns never consult liveness', async () => {
  tmuxAlive = true
  const t = await turn.getTurn('s', 1)
  assert.equal(t.isLive, undefined)
  assert.equal(calls.exists, 0)
  const range = await turn.getTurns('s', { from: 1, to: 1 })
  assert.equal(range[0].isLive, undefined)
  assert.equal(calls.exists, 0)
})

test('not-found / invalid behavior unchanged (null / [] / 0)', async () => {
  assert.equal(await turn.getTurn('nope', -1), null)
  assert.deepEqual(await turn.getTurns('nope', { last: 3 }), [])
  assert.equal(turn.getTurnCount('nope'), 0)
  assert.equal(turn.sessionExists('nope'), false)
  assert.equal(await turn.getTurn('s', 0), null)
  assert.equal(await turn.getTurn('s', 9), null)
  assert.equal(await turn.getTurn('s', -9), null)
  assert.equal(turn.getTurnCount('s'), 2)
  assert.equal(turn.sessionExists('s'), true)
})

test('backend failure counts as not running (no LIVE, no sync)', async () => {
  writeSession('boom', [user('hi', 't1')], '99999999-2222-3333-4444-555555555555')
  const t = await turn.getTurn('boom', -1)
  assert.equal(t.isLive, undefined)
  assert.equal(calls.sync, 0)
})

test('async sync result is awaited (loggable-sync 0.2 async syncSession)', async () => {
  tmuxAlive = true
  const syncFake = require.cache[require.resolve('@ist/loggable-sync', { paths: [path.join(__dirname, '..')] })]
  const orig = syncFake.exports.syncSession
  syncFake.exports.syncSession = async () => ({ matched: true, newContent: 'streaming...' })
  try {
    const t = await turn.getTurn('s', -1)
    assert.equal(t.isLive, true)
    assert.match(t.assistantMessage, /--- Live Output ---\nstreaming\.\.\./)
  } finally {
    syncFake.exports.syncSession = orig
  }
})
