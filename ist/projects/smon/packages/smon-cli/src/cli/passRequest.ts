/**
 * smon pass request — how a worker gets an entry (passbook-design §5).
 *
 *   smon pass request '<match>' [--why <text>]      worker/any ist session: store + notify the manager
 *   smon pass request --list [--all]                open (or all) requests
 *   smon pass request --close <id> [--why <text>]   manager/owner: decline
 *   smon pass add --from-request <id> [--scope …]   manager/owner: accept (crew:M by default)
 *
 * Requests live in ~/.ist/smon/pass-requests/<id>.json (outside passbook.json).
 * The manager notice is `[PASS-REQUEST] <id> <from>: <match> — <why>`, sent with
 * `imessenger send`. No manager on record → the request is only stored and the
 * owner reviews it with --list. A notice failure never loses the request.
 */
import { randomBytes } from 'crypto'
import { imessengerSend, isTimedOut, smonFrom, type ExecFile } from '../messenger/cliSend.js'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { gatherCallerInfo } from './callerGuard.js'
import { emit, identityResolver, resolveWriter, writeEntry, type PassDeps, type PassResult, type PassWriteResult, type WriteOptions } from './pass.js'
import { formatMatch, parseMatch, type PassEffect } from '../passbook/model.js'
import { writerLabel, type PassWriter } from '../passbook/permission.js'

export type RequestStatus = 'open' | 'accepted' | 'closed'

export interface PassRequest {
  id: string
  from: string
  manager: string | null
  match: string
  why: string | null
  at: string
  status: RequestStatus
  /** accepted → entry id; closed → reason */
  entry?: string
  closedBy?: string
  closedAt?: string
  closeNote?: string
}

export interface RequestDeps extends PassDeps {
  /** Deliver a notice to a session (default: `imessenger send <to> <text>`). */
  send?: (to: string, text: string) => void
}

const ID_RE = /^q_[0-9a-f]{8}$/

export function requestDir(home: string = homedir()): string {
  return join(home, '.ist', 'smon', 'pass-requests')
}

export const PASS_REQUEST_FROM = smonFrom('pass-request')

export function defaultSend(to: string, text: string, exec?: ExecFile): void {
  imessengerSend(to, text, PASS_REQUEST_FROM, exec)
}

function notify(deps: RequestDeps, to: string, text: string): string | null {
  try {
    ;(deps.send ?? defaultSend)(to, text)
    return null
  } catch (e) {
    // never retried here; a timeout may still have typed the text
    if (isTimedOut(e)) return 'imessenger timed out — delivery uncertain (not retried)'
    return e instanceof Error ? e.message.split('\n')[0] : String(e)
  }
}

export function loadRequest(id: string, home: string = homedir()): PassRequest | { error: string } {
  if (!ID_RE.test(id)) return { error: `invalid request id '${id}' (expected q_xxxxxxxx)` }
  const path = join(requestDir(home), `${id}.json`)
  if (!existsSync(path)) return { error: `no request ${id}` }
  try {
    const r = JSON.parse(readFileSync(path, 'utf-8'))
    if (!r || r.id !== id || typeof r.from !== 'string' || typeof r.match !== 'string') return { error: `request ${id} is malformed` }
    return r as PassRequest
  } catch (e) {
    return { error: `request ${id} is unreadable (${e instanceof Error ? e.message : String(e)})` }
  }
}

function saveRequest(r: PassRequest, home: string): void {
  const dir = requestDir(home)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${r.id}.json`)
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(r, null, 2) + '\n')
  renameSync(tmp, path)
}

function newRequestId(home: string): string {
  for (;;) {
    const id = 'q_' + randomBytes(4).toString('hex')
    if (!existsSync(join(requestDir(home), `${id}.json`))) return id
  }
}

function fail(code: number, ...err: string[]): PassResult {
  return { code, out: [], err }
}

export function runPassRequest(matchText: string | undefined, o: { why?: string }, deps: RequestDeps = {}): PassResult {
  const home = deps.home ?? homedir()
  const info = deps.caller ?? gatherCallerInfo()
  const from = info.sessionName
  if (!from) return fail(1, 'Error: requests come from an ist session — from the owner terminal, use smon pass add directly.')
  if (!matchText) return fail(1, 'Error: a match is required (re:<regex> | cmd:<program>[ <subcommand>] | script:</abs/path>[#sha256])')
  const m = parseMatch(matchText)
  if (!m.ok) return fail(1, `Error: ${m.error}`)
  const stateManager = typeof info.manager === 'string' && info.manager.trim() ? info.manager.trim() : undefined
  const manager = identityResolver(deps)(from).manager ?? stateManager ?? null
  const why = o.why?.trim() || null
  const req: PassRequest = {
    id: newRequestId(home),
    from,
    manager,
    match: formatMatch(m.value),
    why,
    at: (deps.now ?? new Date()).toISOString(),
    status: 'open',
  }
  saveRequest(req, home)
  const out = [`Request ${req.id} stored: ${req.match}`]
  if (manager) {
    const text = `[PASS-REQUEST] ${req.id} ${from}: ${req.match}${why ? ` — ${why}` : ''} (accept: smon pass add --from-request ${req.id} | decline: smon pass request --close ${req.id})`
    const err = notify(deps, manager, text)
    out.push(err ? `Notice to ${manager} not delivered (${err}) — the request is stored; tell your manager its id.` : `Sent to ${manager}.`)
  } else {
    out.push('No manager on record — the owner reviews it with: smon pass request --list')
  }
  return { code: 0, out, err: [] }
}

export function listRequests(home: string = homedir()): PassRequest[] {
  let files: string[]
  try { files = readdirSync(requestDir(home)).filter((f) => /^q_[0-9a-f]{8}\.json$/.test(f)) } catch { return [] }
  const out: PassRequest[] = []
  for (const f of files) {
    const r = loadRequest(f.slice(0, -5), home)
    if (!('error' in r)) out.push(r)
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

export function runPassRequestList(o: { all?: boolean; json?: boolean }, deps: RequestDeps = {}): PassResult {
  const reqs = listRequests(deps.home ?? homedir()).filter((r) => o.all || r.status === 'open')
  if (o.json) return { code: 0, out: [JSON.stringify(reqs, null, 2)], err: [] }
  if (reqs.length === 0) return { code: 0, out: [o.all ? 'No requests.' : 'No open requests.'], err: [] }
  const out = [`${o.all ? 'Requests' : 'Open requests'} (${reqs.length}):`]
  for (const r of reqs) {
    const tail = r.status === 'open' ? '' : `  [${r.status}${r.closedBy ? ` by ${r.closedBy}` : ''}${r.entry ? ` → ${r.entry}` : ''}]`
    out.push(`  ${r.id}  ${r.at.slice(0, 16)}  ${r.from} → ${r.manager ?? 'owner'}  ${r.match}${r.why ? ` — ${r.why}` : ''}${tail}`)
  }
  return { code: 0, out, err: [] }
}

/** May writer `w` decide request `r`? Owner: any. Manager M: requests addressed to M. */
function mayDecide(w: PassWriter, r: PassRequest): string | null {
  if (w.kind === 'owner') return null
  if (r.manager === w.name) return null
  return `${r.id} is addressed to ${r.manager ?? 'the owner'}, not ${w.name}`
}

export function runPassRequestClose(id: string, o: { why?: string }, deps: RequestDeps = {}): PassResult {
  const home = deps.home ?? homedir()
  const w = resolveWriter('smon pass request --close', deps)
  if ('error' in w) return w.error
  const r = loadRequest(id, home)
  if ('error' in r) return fail(1, `Error: ${r.error}`)
  if (r.status !== 'open') return fail(3, `Error: ${r.id} is already ${r.status}`)
  const no = mayDecide(w.writer, r)
  if (no) return fail(3, `Error: ${no}`)
  const closed: PassRequest = { ...r, status: 'closed', closedBy: writerLabel(w.writer), closedAt: (deps.now ?? new Date()).toISOString() }
  if (o.why?.trim()) closed.closeNote = o.why.trim()
  saveRequest(closed, home)
  const err = notify(deps, r.from, `[PASS-REQUEST] ${r.id} declined by ${closed.closedBy}: ${r.match}${closed.closeNote ? ` — ${closed.closeNote}` : ''}`)
  return { code: 0, out: [`Closed ${r.id} (declined).`, ...(err ? [`Notice to ${r.from} not delivered (${err}).`] : [])], err: [] }
}

/** `smon pass add|hold|block --from-request <id>`: the request's match, decided by its manager or the owner. */
export function runAddFromRequest(effect: PassEffect, matchText: string | undefined, o: WriteOptions, deps: RequestDeps = {}): PassWriteResult {
  const home = deps.home ?? homedir()
  const id = o.fromRequest!
  if (matchText !== undefined) return fail(1, 'Error: give either a match or --from-request, not both')
  const w = resolveWriter(`smon pass ${effect === 'pass' ? 'add' : effect} --from-request`, deps)
  if ('error' in w) return w.error
  const r = loadRequest(id, home)
  if ('error' in r) return fail(1, `Error: ${r.error}`)
  if (r.status !== 'open') return fail(3, `Error: ${r.id} is already ${r.status}`)
  const no = mayDecide(w.writer, r)
  if (no) return fail(3, `Error: ${no}`)
  const res = writeEntry(effect, r.match, { ...o, fromRequest: undefined, from: `request:${r.from}` }, deps)
  if (res.code !== 0 || !res.entry) return res
  saveRequest({ ...r, status: 'accepted', entry: res.entry.id, closedBy: writerLabel(w.writer), closedAt: (deps.now ?? new Date()).toISOString() }, home)
  const err = notify(deps, r.from, `[PASS-REQUEST] ${r.id} accepted by ${writerLabel(w.writer)}: ${res.entry.effect} ${r.match} (${res.entry.id})`)
  return { ...res, out: [...res.out, `Request ${r.id} accepted.`, ...(err ? [`Notice to ${r.from} not delivered (${err}).`] : [])] }
}

export function registerRequestCommand(pass: Command): void {
  pass
    .command('request')
    .description('Request an entry from your manager (workers), or review / decline requests (managers, owner)')
    .argument('[match]', 're:<regex> | cmd:<program>[ <subcommand>] | script:</abs/path>[#sha256]')
    .option('--why <text>', 'Reason shown to the manager (with --close: reason for declining)')
    .option('--list', 'List open requests')
    .option('--all', 'With --list: include accepted and closed requests')
    .option('--json', 'With --list: structured JSON output', false)
    .option('--close <id>', 'Decline an open request')
    .action((match: string | undefined, o: { why?: string; list?: boolean; all?: boolean; json?: boolean; close?: string }) => {
      if (o.list) return emit(runPassRequestList(o))
      if (o.close) return emit(runPassRequestClose(o.close, o))
      emit(runPassRequest(match, o))
    })
}
