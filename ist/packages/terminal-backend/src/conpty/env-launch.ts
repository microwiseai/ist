#!/usr/bin/env node
/**
 * env-launch — bootstrap for the launch paths of winLaunch.ts that cannot pass our environment.
 *
 *   node env-launch.js <b64-env> <entry.js> [...args]
 *     WMI path: replaces process.env with the decoded env, then runs <entry.js> in this process as if
 *     it had been started directly.
 *   node env-launch.js --merge-detach <b64-env> <entry.js> [...args]
 *     Scheduled-task path: merges the decoded variables (IST_* only) into this process's environment
 *     (= the user's own logon environment), starts `node <entry.js>` detached and exits, so the task
 *     ends at once and its registration can be removed.
 */
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const mergeDetach = argv[0] === '--merge-detach'
if (mergeDetach) argv.shift()
const [b64, entry, ...rest] = argv
if (!b64 || !entry) {
  process.stderr.write('usage: env-launch [--merge-detach] <base64-env> <entry.js> [...args]\n')
  process.exit(2)
}
const env = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, string>
if (mergeDetach) {
  const child = spawn(process.execPath, [entry, ...rest], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ...env },
  })
  child.unref()
  process.exit(0)
}
for (const k of Object.keys(process.env)) delete process.env[k]
Object.assign(process.env, env)
// the entry sees `node <entry.js> [...args]` (the env blob stays out of argv)
process.argv.splice(1, 2)
await import(pathToFileURL(entry).href)
