/**
 * WSL-side orchestrator for the L2 Windows-node attach E2E. Self-contained (does NOT import or edit
 * @ist/conpty-devkit) — it stages a Windows-local dir, npm-installs native node-pty there, copies the
 * built @ist/conpty-supervisor + @ist/conpty-attach dists in, then runs payload/attach-e2e.mjs under
 * Windows node.exe and prints the parsed pass table.
 *
 * PREREQ: both packages built (`tsc`) so their dist/ exist. Windows node.exe available (WSL interop).
 * RUN (from experimental/conpty-attach):  node payload/run-e2e-wsl.mjs [--clean]
 *
 * ⚠ Spawns Windows node.exe + real ConPTY sessions. Gate on manager approval (win/raw-console policy)
 *   before executing.
 */
import { spawnSync, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PKG_DIR, '../..')
const SUPERVISOR_DIR = path.join(REPO_ROOT, 'experimental/conpty-supervisor')

const WIN_NODE = process.env.IST_WIN_NODE || '/mnt/c/nvm4w/nodejs/node.exe'
const WIN_NPM_CLI =
  process.env.IST_WIN_NPM_CLI || WIN_NODE.replace(/node\.exe$/, 'node_modules/npm/bin/npm-cli.js')
const clean = process.argv.includes('--clean')

const toWin = (p) => execFileSync('wslpath', ['-w', p], { encoding: 'utf8' }).trim()
const toWsl = (p) => execFileSync('wslpath', ['-u', p], { encoding: 'utf8' }).trim()
function winTempWsl() {
  const t = execFileSync('cmd.exe', ['/c', 'echo %TEMP%'], { encoding: 'utf8', cwd: '/mnt/c' }).trim()
  return toWsl(t)
}
function copyDist(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  fs.copyFileSync(path.join(srcDir, 'package.json'), path.join(destDir, 'package.json'))
  const dist = path.join(srcDir, 'dist')
  if (!fs.existsSync(dist)) throw new Error(`missing build: ${dist} (run tsc first)`)
  fs.cpSync(dist, path.join(destDir, 'dist'), { recursive: true })
}

function main() {
  try {
    const v = execFileSync(WIN_NODE, ['--version'], { encoding: 'utf8' }).trim()
    console.log(`[run] win node ${v}`)
  } catch {
    console.error(`[run] Windows node.exe not found at ${WIN_NODE} (set IST_WIN_NODE). ABORT.`)
    process.exit(3)
  }

  const root = path.join(winTempWsl(), `ist-conpty-attach-e2e-${process.pid}`)
  if (clean) fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'ist-conpty-attach-e2e-staging',
        version: '0.0.0',
        private: true,
        type: 'module',
        dependencies: {
          'node-pty': '^1.1.0',
          '@xterm/headless': '^6.0.0',
          '@xterm/addon-serialize': '^0.14.0',
        },
      },
      null,
      2,
    ),
  )

  console.log(`[run] win npm install in ${root}`)
  const npmCliWin = toWin(WIN_NPM_CLI)
  const inst = spawnSync(
    WIN_NODE,
    [npmCliWin, 'install', '--no-audit', '--no-fund', '--loglevel=error'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (inst.status !== 0) {
    console.error(`[run] npm install failed: ${inst.stderr || inst.stdout}`)
    process.exit(4)
  }

  const istDir = path.join(root, 'node_modules', '@ist')
  fs.mkdirSync(istDir, { recursive: true })
  copyDist(SUPERVISOR_DIR, path.join(istDir, 'conpty-supervisor'))
  copyDist(PKG_DIR, path.join(istDir, 'conpty-attach'))
  fs.copyFileSync(path.join(PKG_DIR, 'payload/attach-e2e.mjs'), path.join(root, 'attach-e2e.mjs'))
  console.log('[run] staged supervisor + conpty-attach + payload')

  const scriptWin = toWin(path.join(root, 'attach-e2e.mjs'))
  const child = spawn(WIN_NODE, [scriptWin], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const pump = (b) => {
    const s = b.toString('utf8')
    out += s
    process.stdout.write(s)
  }
  child.stdout.on('data', pump)
  child.stderr.on('data', pump)
  child.on('exit', (code) => {
    const m = out.match(/ATTACH_JSON_BEGIN\n(.*)\nATTACH_JSON_END/s)
    const summary = m ? JSON.parse(m[1]) : null
    console.log('\n===== ATTACH E2E SUMMARY =====')
    if (summary) {
      for (const r of summary.results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.id}  ${r.detail}`)
      console.log(`  ${summary.passed}/${summary.total} passed`)
    } else {
      console.log('  (no JSON summary parsed)')
    }
    // best-effort staging cleanup
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    process.exit(summary && summary.failed === 0 ? 0 : 1)
  })
}

main()
