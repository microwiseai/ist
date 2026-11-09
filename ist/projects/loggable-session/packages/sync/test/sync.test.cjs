/**
 * syncSession / hasNewContent / getNewContent are async and read the terminal through the
 * @ist/loggable-tail *ViaBackend surface (0.2.0-beta.0).
 *
 * Runs against the built dist (npm run build first) with node:test. No real tmux, no real
 * ~/.ist: HOME is a mkdtemp dir and @ist/loggable-tail is replaced in the require cache by a fake.
 */
const { test, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loggable-sync-test-'))
const origHome = process.env.HOME
process.env.HOME = home // jsonl-reader reads HOME at import time

const state = { alive: true, existsThrows: false, tail: '' }
const calls = { exists: 0, tail: [] }
const resolved = require.resolve('@ist/loggable-tail', { paths: [path.join(__dirname, '..')] })
require.cache[resolved] = {
  id: resolved,
  filename: resolved,
  loaded: true,
  exports: {
    sessionExistsViaBackend: async () => {
      calls.exists++
      if (state.existsThrows) throw new Error('backend down')
      return state.alive
    },
    tailSessionViaBackend: async (name, opts) => {
      calls.tail.push({ name, opts })
      return state.tail
    },
    // legacy sync API must not be used any more
    sessionExists: () => assert.fail('legacy sessionExists called'),
    tailSession: () => assert.fail('legacy tailSession called'),
  },
}

const sync = require('../dist/index.js')

const SID = '11111111-2222-3333-4444-555555555555'
const LOGGED = 'This is the last logged assistant response, long enough to be an anchor for matching.'
function writeSession(name, assistantText) {
  const logDir = path.join(home, '.ist', 'logs', name)
  fs.mkdirSync(logDir, { recursive: true })
  fs.writeFileSync(path.join(logDir, 'metadata.json'), JSON.stringify({ name, claude_session_id: SID }))
  const proj = path.join(home, '.claude', 'projects', '-proj')
  fs.mkdirSync(proj, { recursive: true })
  const lines = [
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } },
  ]
  fs.writeFileSync(path.join(proj, `${SID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}
writeSession('s', LOGGED)

after(() => {
  process.env.HOME = origHome
  if (home.startsWith(os.tmpdir()) && path.basename(home).startsWith('loggable-sync-test-')) {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
beforeEach(() => {
  state.alive = true
  state.existsThrows = false
  state.tail = ''
  calls.exists = 0
  calls.tail = []
})

test('syncSession returns a Promise', () => {
  const p = sync.syncSession('s')
  assert.ok(p instanceof Promise)
  return p
})

test('not running: empty result, terminal not captured', async () => {
  state.alive = false
  const r = await sync.syncSession('s')
  assert.deepEqual(r, { newContent: '', matched: false, anchorText: null, matchPosition: -1, tailLength: 0 })
  assert.equal(calls.tail.length, 0)
})

test('backend failure on liveness counts as not running', async () => {
  state.existsThrows = true
  const r = await sync.syncSession('s')
  assert.equal(r.matched, false)
  assert.equal(r.newContent, '')
  assert.equal(calls.tail.length, 0)
})

test('running: content after the logged anchor is new; tailLines forwarded', async () => {
  state.tail = `${LOGGED}\n\nNEW streaming output`
  const r = await sync.syncSession('s', { tailLines: 42 })
  assert.equal(r.matched, true)
  assert.match(r.newContent, /NEW streaming output/)
  assert.deepEqual(calls.tail, [{ name: 's', opts: { lines: 42 } }])
  assert.equal(await sync.hasNewContent('s'), true)
  assert.match(await sync.getNewContent('s'), /NEW streaming output/)
})

test('running, empty tail: no content', async () => {
  state.tail = '   '
  const r = await sync.syncSession('s')
  assert.equal(r.matched, false)
  assert.equal(r.tailLength, 0)
  assert.equal(await sync.hasNewContent('s'), false)
})

test('running, no metadata: whole tail is new (unmatched)', async () => {
  state.tail = 'some output'
  const r = await sync.syncSession('unknown')
  assert.equal(r.matched, false)
  assert.equal(r.newContent, 'some output')
})
