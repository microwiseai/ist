#!/usr/bin/env node
/**
 * Vendor node-pty's Windows runtime into `vendor/node-pty/` for the published tarball (D14).
 *
 * Why: the GitLab group registry drops `optionalDependencies` from package metadata, so a registry
 * install never gets node-pty. A plain folder (NOT node_modules, NO install script in its
 * package.json) ships the win32 prebuilds inside this package: npm never runs node-gyp for it on
 * any OS, and Windows needs no download at runtime.
 *
 * Copies from the devDependency `node_modules/node-pty` (exact version, see package.json):
 *   lib/**.js (no tests, no maps), prebuilds/win32-{x64,arm64} (no .pdb), LICENSE files,
 *   and a minimal package.json (name/version/main/license only — no scripts, no deps).
 *
 * Usage: node scripts/vendor-node-pty.mjs   (run by prepublishOnly; output is gitignored)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'node_modules', 'node-pty')
const out = join(root, 'vendor', 'node-pty')
const ARCHES = ['win32-x64', 'win32-arm64']

if (!existsSync(join(src, 'package.json'))) {
  console.error(`[vendor-node-pty] ${relative(root, src)} missing — run npm install first`)
  process.exit(1)
}
const srcPkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
const pinned = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies?.['node-pty']
if (srcPkg.version !== pinned) {
  console.error(`[vendor-node-pty] installed node-pty ${srcPkg.version} != pinned devDependency ${pinned} — run npm install`)
  process.exit(1)
}

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const keepLib = (p) => {
  if (statSync(p).isDirectory()) return true
  return p.endsWith('.js') && !p.endsWith('.test.js')
}
cpSync(join(src, 'lib'), join(out, 'lib'), { recursive: true, filter: keepLib })

for (const arch of ARCHES) {
  const from = join(src, 'prebuilds', arch)
  if (!existsSync(from)) {
    console.error(`[vendor-node-pty] node-pty ${srcPkg.version} has no prebuilds/${arch}`)
    process.exit(1)
  }
  cpSync(from, join(out, 'prebuilds', arch), {
    recursive: true,
    filter: (p) => statSync(p).isDirectory() || !p.endsWith('.pdb'),
  })
}

cpSync(join(src, 'LICENSE'), join(out, 'LICENSE'))
if (existsSync(join(src, 'deps', 'winpty', 'LICENSE'))) {
  cpSync(join(src, 'deps', 'winpty', 'LICENSE'), join(out, 'LICENSE.winpty'))
}
// prebuilds/<arch>/conpty/{OpenConsole.exe,conpty.dll} come from the Microsoft.Windows.Console.ConPTY
// NuGet package (microsoft/terminal; nuspec license expression MIT). node-pty ships no notice file
// for them, so add the upstream microsoft/terminal LICENSE text.
const conptyVer = existsSync(join(src, 'third_party', 'conpty'))
  ? readdirSync(join(src, 'third_party', 'conpty')).join(', ')
  : 'unknown'
writeFileSync(
  join(out, 'LICENSE.conpty'),
  `prebuilds/win32-*/conpty/OpenConsole.exe and conpty.dll
Source: NuGet Microsoft.Windows.Console.ConPTY ${conptyVer} (https://github.com/microsoft/terminal), license: MIT

Copyright (c) Microsoft Corporation. All rights reserved.

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED *AS IS*, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
)
writeFileSync(
  join(out, 'package.json'),
  JSON.stringify(
    {
      name: 'node-pty',
      version: srcPkg.version,
      description: `Vendored win32 runtime of node-pty ${srcPkg.version} (lib + prebuilds, no install scripts)`,
      main: srcPkg.main ?? './lib/index.js',
      license: srcPkg.license,
    },
    null,
    2,
  ) + '\n',
)

let bytes = 0
let files = 0
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) walk(p)
    else {
      files++
      bytes += statSync(p).size
    }
  }
}
walk(out)
console.log(`[vendor-node-pty] node-pty ${srcPkg.version} → vendor/node-pty (${files} files, ${(bytes / 1048576).toFixed(2)} MiB)`)
