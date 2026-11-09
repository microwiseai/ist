#!/usr/bin/env node
/**
 * e2e: replay REAL manager commands through the self-watch decision chain.
 *
 *   corpus  = unique Bash commands that self-watched managers asked for
 *             (~/.ist/smon/audit/audit-*.jsonl, session === manager)
 *   chain   = managerGuard (imessenger key screen check, static blocks)
 *             → Approver gate-only: Tier D (built-ins, SAFE, passbook.json)
 *   NO static allow-patterns: autoApproveRules = [] and the passbook view
 *   excludes allow-patterns.json (includeLegacy: false).
 *
 * Verdicts: approve (Tier D would fire 1. Yes; `by` = deciding matchers),
 * block (managerGuard → human), escalate (Tier D no-match → sbot in the real
 * gate-then-bot strategy; `deny:*` → human). Each command is shown in a real
 * Claude Bash dialog layout; `imessenger key` targets show a standard
 * 1 Yes / 2 don't-ask-again / 3 No dialog (synthetic — a target-specific
 * --expect text may not be found there).
 *
 * Usage (after `npm run build`):
 *   node scripts/e2e-guard-corpus.mjs [--out result.json] [--limit N] [--key-only]
 * Read-only: nothing is sent, no keys are pressed (dryRun).
 */
import { readFileSync, readdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Approver, AutoApproveRules } from '@ist/smon-approval'
import { Notifier } from '@ist/smon-core'
import { createManagerGuardHandler } from '../dist/cli/managerGuard.js'
import { resolveAuditRequest } from '../dist/cli/auditedHandler.js'
import { extractCanonicalRequest, resolveApprovalKey } from '../dist/cli/patternProvider.js'
import { createCliNeutralSessionContextResolver } from '../dist/cli/sessionContext.js'
import { PassbookProvider } from '../dist/passbook/provider.js'

const argv = process.argv.slice(2)
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined }
const outFile = opt('--out')
const limit = opt('--limit') ? Number(opt('--limit')) : Infinity
const keyOnly = argv.includes('--key-only')

// ── corpus ──
const auditDir = join(homedir(), '.ist', 'smon', 'audit')
const corpus = new Map()
for (const f of readdirSync(auditDir).filter((n) => /^audit-.*\.jsonl$/.test(n)).sort()) {
  for (const line of readFileSync(join(auditDir, f), 'utf8').split('\n')) {
    if (!line) continue
    let r; try { r = JSON.parse(line) } catch { continue }
    const t = r?.request?.type === 'bash' ? r.request.target : null
    if (!t || !t.trim() || !r.session || r.session !== r.manager) continue
    if (keyOnly && !/imessenger\S*\s+(?:-\S+\s+)*key\b/.test(t.replace(/\s+/g, ' '))) continue
    const e = corpus.get(t) ?? { target: t, session: r.session, count: 0 }
    e.count++
    corpus.set(t, e)
  }
}
const rows = [...corpus.values()].slice(0, limit)

// ── chain ──
export function screenFor(target) {
  const lines = target.split('\n')
  const W = Math.max(60, ...lines.map((l) => [...l].length + 3))
  return ['─'.repeat(W), ' Bash command', ' Run shell command', '╌'.repeat(W), ...lines.map((l) => ` │ ${l}`), '╌'.repeat(W),
    ' This command requires approval', '', ' Do you want to proceed?', ' ❯ 1. Yes',
    "   2. Yes, and don't ask again for this command in /home/x/proj", '   3. No', '', ' Esc to cancel · Tab to amend'].join('\n')
}
const keyTargetScreen = screenFor('npm test')
const notifier = new Notifier({ notifySession: '-', dryRun: true })
let rowLog = []
let curScreen = ''
notifier.log = (m) => rowLog.push(String(m))
notifier.notify = () => null
const passbook = new PassbookProvider({ includeLegacy: false })
const approver = new Approver({
  entryLevel: 'gate-only', autoApproveRules: new AutoApproveRules([]), notifier, dryRun: true,
  cliTypeResolver: () => 'claude', permissionExtractor: extractCanonicalRequest, approvalKeyResolver: resolveApprovalKey,
  escalationDetail: 'line', sessionContextResolver: createCliNeutralSessionContextResolver(),
  passbookFor: (s) => passbook.forSession(s), captureScreen: () => curScreen,
})
const guard = createManagerGuardHandler(approver, {
  resolveRequest: resolveAuditRequest, resolveCliType: () => 'claude', captureTarget: () => keyTargetScreen, log: () => {},
})

const out = []
for (const r of rows) {
  curScreen = screenFor(r.target)
  rowLog = []
  let res
  try { res = await guard.handlePermission(r.session, curScreen, { consecutiveApproves: 0 }) } catch (e) { res = { action: 'error', reason: String(e?.message ?? e) } }
  approver.reset?.(r.session)
  const would = rowLog.map((l) => /Would auto-approve \((.*)\)\s*$/.exec(l)?.[1]).find(Boolean)
  const verdict = (res.action === 'skipped' && res.reason === 'dry-run' && would) || res.action === 'approved' ? 'approve'
    : /^manager-guard:block/.test(res.reason) ? 'block' : res.action === 'escalated' ? (/^tierD:deny/.test(res.reason) ? 'escalate-human' : 'escalate-bot') : 'other'
  out.push({ session: r.session, count: r.count, verdict, by: would ?? res.reason, target: r.target })
}

// ── summary ──
const sum = (xs) => xs.reduce((a, x) => a + x.count, 0)
const R = sum(out)
console.log(`${out.length} unique commands, ${R} requests (no static allow-patterns)`)
for (const v of ['approve', 'escalate-bot', 'escalate-human', 'block', 'other']) {
  const xs = out.filter((x) => x.verdict === v)
  if (!xs.length) continue
  console.log(`\n${v}: ${xs.length} unique, ${sum(xs)} req (${((100 * sum(xs)) / R).toFixed(1)}%)`)
  const by = new Map()
  for (const x of xs) {
    const k = v === 'approve'
      ? [...new Set(x.by.match(/passbook|safe|builtin|rule|cd/g) ?? [x.by.slice(0, 40)])].sort().join('+')
      : x.by.replace(/passbook:[\w-]+/g, 'passbook:*').replace(/\s*\(.*$/, '').slice(0, 70)
    by.set(k, (by.get(k) ?? 0) + x.count)
  }
  for (const [k, n] of [...by].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${String(n).padStart(5)}  ${k}`)
}
if (outFile) writeFileSync(outFile, JSON.stringify(out, null, 1))
