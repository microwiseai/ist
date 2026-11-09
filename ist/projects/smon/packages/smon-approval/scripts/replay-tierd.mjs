#!/usr/bin/env node
/**
 * replay-tierd — replay audited bash requests through the Tier D gate (dist/)
 * and diff two runs (e.g. before/after a gate change).
 *
 *   node scripts/replay-tierd.mjs run  --out <file.jsonl> [--audit <dir>] [--allow <allow-patterns.json>]
 *   node scripts/replay-tierd.mjs diff <before.jsonl> <after.jsonl> [--examples N]
 *
 * `run` reads ~/.ist/smon/audit/audit-*.jsonl, keeps bash requests whose
 * decision was escalate/approve, dedupes by target and evaluates each with the
 * CURRENT build (run `npm run build` first). The audit corpus and outputs
 * contain personal commands — keep them out of the repo (write to a scratch dir).
 * A request whose audited reason was `unparseable:truncated` is replayed with
 * the producer's `truncated` flag (the audit does not store the flag itself).
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : def
}
const OUTCOME = { MATCH: 'approve', NO_MATCH: 'escalate', DENY: 'deny' }

async function run() {
  const out = opt('--out')
  if (!out) throw new Error('--out <file> required')
  const auditDir = opt('--audit', path.join(os.homedir(), '.ist/smon/audit'))
  const allowFile = opt('--allow', path.join(os.homedir(), '.ist/smon/allow-patterns.json'))
  const { evaluateTierD } = await import(pathToFileURL(path.join(root, 'dist/deterministicGate.js')).href)
  const { AutoApproveRules } = await import(pathToFileURL(path.join(root, 'dist/autoApproveRules.js')).href)
  const rules = new AutoApproveRules(JSON.parse(fs.readFileSync(allowFile, 'utf8')).patterns)

  const seen = new Map()
  for (const f of fs.readdirSync(auditDir).filter((x) => /^audit-.*\.jsonl$/.test(x)).sort()) {
    for (const line of fs.readFileSync(path.join(auditDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      let r
      try { r = JSON.parse(line) } catch { continue }
      const a = r?.decision?.action
      if (r?.request?.type !== 'bash' || !r.request.target || (a !== 'escalate' && a !== 'approve')) continue
      if (!seen.has(r.request.target)) seen.set(r.request.target, { a, r: r.decision.reason ?? '' })
    }
  }
  const lines = []
  for (const [t, audit] of seen) {
    const truncated = /unparseable:truncated/.test(audit.r)
    const v = evaluateTierD('replay', { type: 'bash', action: 'execute', target: t, isQuestion: true, fullMatch: t, ...(truncated ? { truncated } : {}) }, { autoApproveRules: rules })
    lines.push(JSON.stringify({ t, audit: audit.a, o: OUTCOME[v.outcome], reason: v.reason }))
  }
  fs.writeFileSync(out, lines.join('\n') + '\n')
  console.log(`replayed ${lines.length} unique bash targets → ${out}`)
}

function diff() {
  const [a, b] = args.slice(1, 3)
  const n = Number(opt('--examples', '20'))
  const load = (f) => new Map(fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((x) => [x.t, x]))
  const A = load(a)
  const B = load(b)
  const trans = new Map()
  const changed = []
  for (const [t, x] of A) {
    const y = B.get(t)
    if (!y || x.o === y.o) continue
    const k = `${x.o}→${y.o}`
    trans.set(k, (trans.get(k) ?? 0) + 1)
    changed.push({ k, t, before: x.reason, after: y.reason })
  }
  console.log(`targets: ${A.size}; changed: ${changed.length}`)
  for (const [k, c] of trans) console.log(`  ${k}: ${c}`)
  const byReason = new Map()
  for (const c of changed) {
    const r = c.after.replace(/:[^:]*$/, '')
    byReason.set(`${c.k} ${r}`, (byReason.get(`${c.k} ${r}`) ?? 0) + 1)
  }
  console.log('by new reason:')
  for (const [k, c] of [...byReason].sort((p, q) => q[1] - p[1])) console.log(`  ${c}\t${k}`)
  console.log(`examples (first ${n}):`)
  for (const c of changed.slice(0, n)) console.log(`  [${c.k}] ${c.t.replace(/\s+/g, ' ').slice(0, 160)}\n      after: ${c.after}`)
}

if (args[0] === 'run') await run()
else if (args[0] === 'diff') diff()
else console.error('usage: replay-tierd.mjs run --out <f> | diff <before> <after>')
