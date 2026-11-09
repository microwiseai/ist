#!/usr/bin/env node
/**
 * Windows probe: does a GLOBAL registry install load node-pty (D14 vendor path) and spawn a pty?
 *
 * Prereq (Windows):  glpkg install -g @ist/conpty-supervisor@<version> --group microwiseai
 * Run:               node probe-node-pty-sources.mjs            (file may live anywhere)
 *
 * Cases (each in a CHILD node process so the module cache never leaks): auto, vendor forced, and
 * vendor forced with npm pointed at a dead registry (offline — the vendor path never calls npm).
 * Each spawns `cmd.exe /d /c echo PTY_OK_<pid>` through node-pty and prints origin + ok + ms.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

if (process.argv[2] === '--child') {
  const sup = await import(pathToFileURL(process.argv[3]).href)
  const t0 = Date.now()
  let mod
  try {
    mod = sup.loadNodePty()
  } catch (e) {
    console.log(JSON.stringify({ ok: false, loadMs: Date.now() - t0, error: String(e.message).slice(0, 400) }))
    process.exit(0)
  }
  const loadMs = Date.now() - t0
  const tag = `PTY_OK_${process.pid}`
  const p = mod.spawn('cmd.exe', ['/d', '/c', `echo ${tag}`], { cols: 80, rows: 24, useConpty: true })
  let out = ''
  const done = (ok, extra = {}) => {
    console.log(JSON.stringify({ ok, loadMs, origin: sup.nodePtyOrigin(), sawOutput: out.includes(tag), ...extra }))
    process.exit(0)
  }
  p.onData((d) => {
    out += d
    if (out.includes(tag)) done(true)
  })
  p.onExit((e) => setTimeout(() => done(out.includes(tag), { exitCode: e.exitCode }), 300))
  setTimeout(() => done(false, { error: 'timeout 15s', tail: out.slice(-200) }), 15000)
} else {
  const npmRoot = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm root -g'], { encoding: 'utf8' }).trim()
  const pkgDir = join(npmRoot, '@ist', 'conpty-supervisor')
  const entry = join(pkgDir, 'dist', 'index.js')
  const version = execFileSync(process.execPath, ['-p', `require(${JSON.stringify(join(pkgDir, 'package.json'))}).version`], { encoding: 'utf8' }).trim()
  console.log(`supervisor ${version} @ ${entry}  node ${process.version} ${process.platform}-${process.arch}`)
  const dead = { npm_config_registry: 'http://127.0.0.1:9', npm_config_fetch_retries: '0', npm_config_fetch_timeout: '5000' }
  const cases = [
    { name: 'auto', env: {} },
    { name: 'vendor', env: { IST_NODE_PTY_SOURCE: 'vendor' } },
    { name: 'vendor (OFFLINE)', env: { IST_NODE_PTY_SOURCE: 'vendor', ...dead } },
  ]
  for (const c of cases) {
    const t0 = Date.now()
    const r = spawnSync(process.execPath, [process.argv[1], '--child', entry], { env: { ...process.env, ...c.env }, encoding: 'utf8', timeout: 60000 })
    const line = (r.stdout || '').trim().split('\n').pop() || `{"ok":false,"error":${JSON.stringify((r.stderr || r.error?.message || '').slice(0, 300))}}`
    console.log(`[${c.name}] totalMs=${Date.now() - t0} ${line}`)
  }
}
