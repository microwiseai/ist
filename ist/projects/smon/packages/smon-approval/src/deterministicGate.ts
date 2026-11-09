/**
 * deterministicGate — Tier D (Deterministic Gate, no LLM)
 *
 * The single place where ALL deterministic auto-approval judgment is made.
 *
 * Evaluation order (fixed):
 *   1. DENY           — safety denylist (dangerous) → MUST escalate to human
 *   1a. rules-guard   — `smon allow <write>` / writes to ~/.ist/smon|sbot → DENY
 *   1b. bash segments — split on && || ; | newline (segmentCommand.ts):
 *        unparseable → NO_MATCH humanOnly (+ 'dangerous-looking text' label;
 *        DENY only via user dangerousPatterns / structural sbot danger in step 1,
 *        rules-guard 1a, or remoteWriteScan); any segment remote-write/denylisted → DENY;
 *        compound → every segment must MATCH rule/SAFE (cd/assign = context)
 *   1c. sensitive path — an operand / file_path points at credentials
 *        (sbot findSensitivePath) → NO_MATCH humanOnly (no rule, no SAFE, no bot)
 *   1d. undeterminable — sbot could not judge the command (too deep / parser
 *        error) → NO_MATCH humanOnly (same slot as 1c; DENY still outranks)
 *   2. autoApproveRules — runtime regex allow-rules  → MATCH (approve)  [SSOT]
 *   3. SAFE           — safety allowlist (safe ops)   → MATCH (approve)
 *   4. else           → NO_MATCH (hand off to Tier B / bot)
 *
 * NOTE (M2c / de-Claude): the former "profile allowedTools" step (Claude Code
 * tool taxonomy — Read/Bash(git:*)/Path(~/*)) has been RETIRED from the approval
 * decision. The single source of truth for deterministic auto-approval is the
 * runtime regex (autoApproveRules, from `smon allow` / allow-patterns.json);
 * profile `allowedTools` is no longer consulted to approve. The Approver emits a
 * one-time migration hint when a request that a profile's allowedTools *would*
 * have approved now falls through to NO_MATCH.
 *
 * Outcomes:
 *   - MATCH    → Tier D auto-approves (subject to Layer A'/B/C in the Approver)
 *   - DENY     → dangerous; always escalate (never approve, never bot)
 *   - NO_MATCH → ambiguous; defer to Tier B (bot). Approver logs the D→B transition.
 */

import {
  PermissionRequest, evaluateSafety, findSensitivePath, sensitivePathReason, legacyDangerText,
  findDangerousCommand, isUndeterminable,
} from '@ist/sbot'
import { homedir } from 'os'
import { AutoApproveRules } from './autoApproveRules.js'
import { segmentCommand, commandText, remoteWriteMatch, remoteWriteScan, stripWrappers, maskDataQuotes, Segment } from './segmentCommand.js'
import { rulesGuardVerdict } from './rulesGuard.js'
import { routeUnparseable, routeSensitive } from './unparseablePolicy.js'
import { judgeScratchpadTargets, judgeWriteTargets, isInside, protectedWriteTarget, type SessionContext } from './sessionPaths.js'
import { viewFor, strongest, parseHttpUrl, type PassbookView, type PassEntry, type PassJudgement, type PassJudgeContext, type SessionIdentity } from './passbook.js'
import type { CommandAnalyzer, AnalyzerSegment } from './analyzerContract.js'
import { analyzerHumanOnly } from './unparseablePolicy.js'
import { permissionConfigChecker, DEFAULT_CLI_ADAPTER, type CliPermissionAdapter } from './cliAdapter.js'

export type TierDOutcome = 'MATCH' | 'NO_MATCH' | 'DENY'

export interface TierDVerdict {
  outcome: TierDOutcome
  /** Human/audit-readable reason, tier-prefixed (e.g. "tierD:safe"). */
  reason: string
  /**
   * Which sub-rule produced the verdict: 'deny' | 'rule' | 'safe' | 'none', or
   * 'segments' when a compound bash command was approved segment-by-segment.
   */
  rule: 'deny' | 'rule' | 'safe' | 'segments' | 'none'
  /**
   * NO_MATCH only: a human must decide — the bot (Tier B) must NOT be asked
   * (e.g. a command whose operands point at credentials). Absent = false.
   */
  humanOnly?: boolean
  /** passbook entry id that produced the verdict, if any. */
  entry?: string
}

/**
 * sbot >= feat/bash-header-scanner adds an optional `truncated` flag to
 * PermissionRequest (screen command not provably complete). Declared locally
 * so this package works with both old and new sbot builds without a bump.
 */
type MaybeTruncated = PermissionRequest & { truncated?: boolean }

export interface TierDOptions {
  /** Legacy runtime regex allow-rules (kept as-is; consulted after the passbook). */
  autoApproveRules?: AutoApproveRules
  /**
   * passbook (docs/passbook-design.md): a per-session view, or raw entries that
   * the gate scopes with `identity` (default: { name: sessionName }).
   * Absent → behaviour is exactly the legacy one.
   *   block → DENY, hold → NO_MATCH humanOnly, pass → MATCH.
   * Strength across stores: a passbook block/hold outranks any legacy rule /
   * SAFE pass; the built-in safety lines (sbot DENY, rules-guard, sensitive,
   * undeterminable, unparseable routing, output-redirect) outrank passbook pass.
   * TODO(P4): unparseable commands are judged per segment via command-analyzer;
   * until then only reach:'whole' block/hold entries reach them.
   */
  passbook?: PassbookView | readonly PassEntry[]
  /** Who the request comes from (passbook scope resolution). */
  identity?: SessionIdentity
  /** Injected I/O for passbook matchers (script sha256, manager lookup). */
  passbookContext?: PassJudgeContext
  /**
   * One-use pass (design v2 §3A.4): consume a pass for (session, command) and
   * return true if one existed — e.g. `(s, c) => !!oncePasses.consume(s, c)`.
   */
  oncePass?: (session: string, command: string) => boolean
  /**
   * P4: @ist/command-analyzer (injected; see analyzerContract.ts). When set,
   * a command the strict segmenter refuses (heredoc, for/while, `$( )`,
   * variables …) is analyzed structurally and judged per segment against the
   * passbook / rules / SAFE; only what cannot be judged escalates. An executing
   * heredoc (`python3 - <<EOF`) goes to the bot. Its programWords also replaces
   * the passbook's temporary normalizer.
   */
  analyzer?: CommandAnalyzer
  projectPath?: string
  /** Home dir for the rules-guard (tests); defaults to os.homedir(). */
  home?: string
  /**
   * Who judges what the gate cannot read (unparseable bash, glob-only
   * sensitive-path hits) — see unparseablePolicy.ts.
   *   'human'  (default, legacy): every such request is humanOnly.
   *   'policy' (owner direction 2026-10-09): only truly dangerous /
   *            uninterpretable ones stay humanOnly; the rest are NO_MATCH for
   *            the bot (never rule/SAFE-approved).
   */
  unparseableRouting?: 'human' | 'policy'
  /**
   * The session's own workspace / scratchpad (sessionContext.ts). Enables the
   * owner-decision-B scratchpad exception and the bot-route write-target check;
   * absent → neither (fail-closed: every redirect / scratchpad write → human).
   */
  session?: SessionContext
  /**
   * command-analyzer integration point (case D): a normalizer that may restore
   * a screen-wrapped / elided command before judgment. It may only clear
   * `truncated` when it has the COMPLETE text (e.g. from the transcript); the
   * gate otherwise keeps treating '…' / truncated as human-only. Not wired yet.
   */
  normalizeCommand?: (target: string, meta: { truncated: boolean }) => { text: string; truncated: boolean }
  /**
   * The session's CLI adapter (owner decision 2026-10-09; chosen by ctx.cli).
   * Its permissionConfigPaths are the CLI's own permission settings: a WRITE to
   * them is DENY at rules-guard level (no passbook pass), reads are allowed.
   *   undefined → DEFAULT_CLI_ADAPTER (claude fallback until smon-cli injects
   *               the session's adapter — keeps the write block, pre-0.6.1)
   *   null      → this CLI has no adapter: no CLI-specific path is special
   */
  cliAdapter?: CliPermissionAdapter | null
}

/** Internal: the resolved checker for this evaluation. */
type GateOptions = TierDOptions & { permissionConfig?: (path: string, cwd?: string) => string | null }

/**
 * Evaluate a permission request through the Tier D deterministic gate.
 */
export function evaluateTierD(
  sessionName: string,
  request: PermissionRequest,
  options: TierDOptions = {}
): TierDVerdict {
  if (options.normalizeCommand && request.type === 'bash' && request.target) {
    const n = options.normalizeCommand(request.target, { truncated: (request as MaybeTruncated).truncated === true })
    request = { ...request, target: n.text, fullMatch: n.text, ...(n.truncated ? { truncated: true } : { truncated: false }) } as PermissionRequest
  }
  const adapter = options.cliAdapter === undefined ? DEFAULT_CLI_ADAPTER : options.cliAdapter
  if (adapter) {
    const home = options.home ?? homedir()
    const permissionConfig = permissionConfigChecker(adapter, {
      home,
      workspace: options.session?.workspace,
      cwd: options.session?.workspace,
    })
    options = { ...options, permissionConfig } as GateOptions
  }
  if (options.passbook && !isView(options.passbook)) {
    options = { ...options, passbook: viewFor(options.passbook, options.identity ?? { name: sessionName }) }
  }
  // Fetch (sbot ≥2.6.5 `type: 'fetch'`, target = URL): judged ONLY by passbook
  // url/domain entries — no legacy regex, no SAFE, no bot, no one-use pass.
  if ((request.type as string) === 'fetch') return evaluateFetch(request, options)
  const v0 = evaluateTierDInner(request, options)
  const v = applyRedirectGuard(v0, request, options)
  // ── one-use pass (design v2 §3A.4) ──
  //   A judge answered "[B] approved, run it again" for this exact command:
  //   the re-run passes once. Never overrides a DENY (built-in / passbook block).
  //   Consumed only when it changes the outcome.
  if (v.outcome === 'NO_MATCH' && options.oncePass && request.target &&
      options.oncePass(sessionName, request.target)) {
    return { outcome: 'MATCH', reason: `tierD:once (was ${v.reason})`, rule: 'rule' }
  }
  return v
}

function applyRedirectGuard(v: TierDVerdict, request: PermissionRequest, options: TierDOptions): TierDVerdict {
  // ── output-redirect guard (owner-approved 2026-10-06) ──
  //   An allow rule / SAFE pattern matches the command TEXT (`^grep` also
  //   matches `grep a b > out.txt`), so a bash MATCH whose command writes to a
  //   file via an output redirect is demoted to a human escalation. Only
  //   `/dev/null` targets and fd duplications (`2>&1`, `>&2`) are exempt —
  //   and (owner decision B, 2026-10-09) targets inside the session's OWN
  //   scratchpad. Strictly tightens: never turns NO_MATCH/DENY into MATCH.
  if (v.outcome === 'MATCH' && request.type === 'bash' && request.target) {
    const w = outputRedirectTarget(request.target)
    if (w !== null && !allInScratchpad(outputRedirectTargets(request.target), request.target, options)) {
      return {
        outcome: 'NO_MATCH',
        reason: `tierD:no-match:output-redirect:${w || '(empty)'}`,
        rule: 'none',
        humanOnly: true,
      }
    }
  }
  return v
}

/**
 * First unquoted OUTPUT redirect target that writes to a file, or null.
 * Handles `>`, `>>`, `>|`, `N>`, `N>>`, `&>`, `&>>`, `>&word` (word not an fd
 * number / `-` = stdout+stderr to a file) and `<>` (read-write open). Exempt:
 * target `/dev/null` and fd duplication (`2>&1`, `>&2`, `>&-`). Input
 * redirects (`<`, `<&`) are ignored. Quotes / backslash escapes are honoured so
 * a quoted `">"` argument is data. Returns '' for a redirect without a target.
 * FAIL-CLOSED: text it cannot scan (unbalanced quote, trailing `\`, `>( … )`) yields
 * '(unparseable)' — treated as a redirect, never as "no redirect".
 */
export const UNSCANNABLE = '(unparseable)'
export function outputRedirectTarget(text: string): string | null {
  return outputRedirectTargets(text)[0] ?? null
}

/**
 * Every output-redirect target in order (same scanner as outputRedirectTarget,
 * which returns only the first). Scanning stops at the first construct it
 * cannot read; that event is reported as UNSCANNABLE (fail-closed).
 */
export function outputRedirectTargets(text: string): string[] {
  const out: string[] = []
  const n = text.length
  let i = 0
  const readWord = (start: number): [string, number] => {
    let j = start
    while (j < n && (text[j] === ' ' || text[j] === '\t')) j++
    let w = ''
    // `> #x` / `>#x`: the target position starts a comment in bash (H1).
    if (text[j] === '#') return [UNSCANNABLE, n]
    while (j < n && !/[\s;&|<>()]/.test(text[j])) {
      const c = text[j]
      if (c === '$' && (text[j + 1] === "'" || text[j + 1] === '"')) return [UNSCANNABLE, n]
      if (c === '\\' && j + 1 < n) { w += text[j + 1]; j += 2; continue }
      if (c === "'" || c === '"') {
        const close = text.indexOf(c, j + 1)
        if (close < 0) return [UNSCANNABLE, n] // unbalanced quote in target
        w += text.slice(j + 1, close)
        j = close + 1
        continue
      }
      w += c
      j++
    }
    return [w, j]
  }
  // true when the next char would begin a new shell word (start, after blank
  // or an operator char). Used to recognise bash comments (word-initial '#').
  let wordStart = true
  while (i < n) {
    const c = text[i]
    // QA critical 2026-10-07 (H1): constructs this scanner does not model are
    // fail-closed, exactly like segmentCommand's lexer —
    //   word-initial '#' (comment; also `>#x`): bash ignores the rest of the
    //   line, so quote-pairing beyond it no longer matches bash;
    //   `$'…'` / `$"…"`: ANSI-C escapes (`$'\''`) close quotes differently.
    if (c === '#' && wordStart) { out.push(UNSCANNABLE); return out }
    if (c === '$' && (text[i + 1] === "'" || text[i + 1] === '"')) { out.push(UNSCANNABLE); return out }
    if (c === '\\') {
      if (i + 1 >= n) { out.push(UNSCANNABLE); return out } // trailing backslash
      // `\⏎` is a line continuation: it joins words, so it does not end one.
      if (text[i + 1] !== '\n') wordStart = false
      i += 2
      continue
    }
    if (c === "'") {
      const close = text.indexOf("'", i + 1)
      if (close < 0) { out.push(UNSCANNABLE); return out } // fail closed: cannot scan past it
      i = close + 1
      wordStart = false
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      if (j >= n) { out.push(UNSCANNABLE); return out } // unbalanced double quote
      i = j + 1
      wordStart = false
      continue
    }
    wordStart = /[\s;&|<>()]/.test(c)
    const readWrite = c === '<' && text[i + 1] === '>'
    if (c !== '>' && !readWrite) { i++; continue }
    if (c === '>' && text[i + 1] === '(') { out.push(UNSCANNABLE); return out } // process substitution `>( … )`
    let j = i + 1
    if (readWrite) j = i + 2
    else {
      const ampBefore = text[i - 1] === '&' // `&>` / `&>>`
      if (text[j] === '>') j++ // `>>`
      if (text[j] === '|') j++ // `>|`
      if (!ampBefore && text[j] === '&') {
        // `>&word`: fd duplication when word is a number or '-'
        const [w, end] = readWord(j + 1)
        if (/^(\d+|-)$/.test(w)) { i = end; continue }
        if (w !== '/dev/null') { out.push(w); if (w === UNSCANNABLE) return out }
        i = end
        continue
      }
    }
    const [w, end] = readWord(j)
    if (w !== '/dev/null') { out.push(w); if (w === UNSCANNABLE) return out }
    i = end
  }
  return out
}

// ─── built-in fleet messaging (owner decision 2026-10-09 decision-guard-crew-1009) ───

const MESSAGING_PROGRAMS = new Set(['imessenger', 'isesh'])

function messagingProgram(s: Segment): string | null {
  if (s.kind !== 'command') return null
  const p = (stripWrappers(s.words)[0] ?? '').replace(/^.*\//, '')
  return MESSAGING_PROGRAMS.has(p) ? p : null
}

/** `imessenger key` keys that move the menu focus (pick a non-default option with Enter). */
const KEY_MOVE = /^(up|down|left|right|tab|btab|home|end|pageup|pagedown)$/i

/**
 * `imessenger approve <S> N` / `approve-key <S> N` / `key <S> … N …` with N ≥ 2
 * picks a CLI "remember" (non-default) option on another session → block.
 * `key` also blocks focus-moving keys (Down/Up/Tab… — e.g. `Down Enter` is the
 * same pick by navigation). `approve` / `approve-key` are deprecated in
 * messenger-cli 0.6.0 but still parsed. null = not blocked.
 */
function messagingBlock(s: Segment): string | null {
  const w = stripWrappers(s.words)
  if ((w[0] ?? '').replace(/^.*\//, '') !== 'imessenger') return null
  if (w.slice(1).find((a) => !(a.startsWith('-') && a.length > 1)) === 'key') {
    // key <S> <key...> [--expect <text>] [--force]: option values are not keys
    const keys: string[] = []
    let seenSub = false
    let seenSession = false
    for (let i = 1; i < w.length; i++) {
      const a = w[i]
      if (a === '--expect') { i++; continue }
      if (a.startsWith('--expect=')) continue
      if (a.startsWith('-') && a.length > 1) continue
      if (!seenSub) { seenSub = true; continue }
      if (!seenSession) { seenSession = true; continue }
      keys.push(a)
    }
    const n = keys.find((k) => /^\d+$/.test(k) && Number(k) >= 2)
    if (n !== undefined) return `imessenger key <session> ${n} (selects a non-default / remember option)`
    const mv = keys.find((k) => KEY_MOVE.test(k))
    if (mv !== undefined) return `imessenger key <session> ${mv} … (moves the menu focus off the default option)`
    return null
  }
  const args = w.slice(1).filter((a) => !(a.startsWith('-') && a.length > 1))
  const sub = args[0]
  if (sub !== 'approve' && sub !== 'approve-key') return null
  const n = args[2]
  if (n !== undefined && /^\d+$/.test(n) && Number(n) >= 2) return `imessenger ${sub} <session> ${n} (selects a non-default / remember option)`
  return null
}

/**
 * Segments of a bash command for the messaging built-in. A command the strict
 * segmenter refuses only because of message text (long / multi-line quoted
 * bodies) is re-read with the data quotes masked (maskDataQuotes flatten) —
 * `$( … )` / backticks inside double quotes stay visible and keep it refused.
 * A '…' (part not visible) is never re-read.
 */
/**
 * Join a line break that ends an imessenger / isesh statement onto the next
 * line when that line, judged alone, is NOT a command (an argument the screen
 * wrapped: `isesh start w -w\n/home/u/proj`). A next line that is a command of
 * its own (MATCH / DENY alone, e.g. `rm -rf ~`) keeps the break.
 */
function joinMessagingWraps(target: string, judgeAlone: (t: string) => TierDOutcome): string {
  if (!target.includes('\n')) return target
  const lines = target.split('\n')
  let out = lines[0]
  for (let i = 1; i < lines.length; i++) {
    const masked = maskDataQuotes(out, { flatten: true })
    const lastStmt = masked.split(/&&|\|\||[;|&\n(]/).pop() ?? ''
    const prog = (stripWrappers(lastStmt.trim().split(/\s+/))[0] ?? '').replace(/^.*\//, '')
    const next = lines[i].trim()
    const openQuote = (masked.match(/"/g)?.length ?? 0) % 2 === 1 || (masked.match(/'/g)?.length ?? 0) % 2 === 1
    if (!openQuote && MESSAGING_PROGRAMS.has(prog) && next && judgeAlone(next) === 'NO_MATCH') out += ' ' + next
    else out += '\n' + lines[i]
  }
  return out
}

function messagingSegments(target: string, truncated: boolean, judgeAlone?: (t: string) => TierDOutcome): { segments: Segment[]; flat: boolean } | null {
  if (!truncated) {
    const p = segmentCommand(target)
    if (p.ok && !(judgeAlone && target.includes('\n'))) return { segments: p.segments, flat: false }
    if (judgeAlone && target.includes('\n')) {
      const joined = joinMessagingWraps(target, judgeAlone)
      if (joined !== target) {
        const pj = segmentCommand(joined)
        if (pj.ok) return { segments: pj.segments, flat: true }
        target = joined
      } else if (p.ok) return { segments: p.segments, flat: false }
    }
  }
  const flat = maskDataQuotes(target, { flatten: true })
  // '…' OUTSIDE message text = part of the command not visible → never re-read
  if (flat.includes('…')) return null
  if (flat === target && !truncated) return null
  const p = segmentCommand(flat)
  return p.ok ? { segments: p.segments, flat: true } : null
}

/**
 * Built-in: segments whose program is imessenger / isesh pass fleet-wide (no
 * rule needed); `approve … N≥2` is blocked; a passbook block / hold still wins.
 *   → verdict when EVERY command segment is messaging (or one is blocked)
 *   → { segments } when mixed and only the masked re-read parses (the rest is
 *     judged normally on those segments)
 *   → null otherwise (normal flow; judgeSegment passes messaging segments)
 */
function messagingVerdict(request: PermissionRequest, options: TierDOptions): TierDVerdict | { segments: Segment[] } | null {
  if (request.type !== 'bash' || !request.target) return null
  const truncated = (request as MaybeTruncated).truncated === true
  const judgeAlone = (t: string): TierDOutcome =>
    evaluateTierDInner({ ...request, target: t, fullMatch: t, truncated: false } as PermissionRequest, { ...options, analyzer: undefined }).outcome
  const ms = messagingSegments(request.target, truncated, judgeAlone)
  if (!ms) return null
  const cmds = ms.segments.filter((s) => s.kind === 'command')
  const msg = cmds.filter((s) => messagingProgram(s))
  if (!msg.length) return null
  for (const s of msg) {
    const b = messagingBlock(s)
    if (b) return { outcome: 'DENY', reason: `tierD:deny:builtin:${b}`, rule: 'deny' }
    const pj = judgeSegmentPass(s, options)
    if (pj && pj.effect !== 'pass') return passVerdict(pj)
  }
  if (msg.length === cmds.length) {
    return { outcome: 'MATCH', reason: `tierD:builtin:messaging[${msg.map((s) => messagingProgram(s)).join('|')}]`, rule: 'rule' }
  }
  // mixed: the messaging segments pass, the rest is judged normally on the
  // re-read segments (also under sbot's 'truncated' flag when no '…' is
  // outside message text — owner: line wrapping must not send it to a human)
  return ms.flat || truncated ? { segments: ms.segments } : null
}

function evaluateTierDInner(
  request: PermissionRequest,
  options: TierDOptions
): TierDVerdict {
  // Quoted message / data arguments are data, not commands (owner decision
  // 2026-10-09): sbot's whole-string checks see the text with them masked.
  const scanRequest = request.type === 'bash' && request.target
    ? { ...request, target: maskDataQuotes(request.target), fullMatch: maskDataQuotes(request.target) } as PermissionRequest
    : request
  // Run safety evaluation once; it yields both the denylist (reject) and the
  // allowlist (approve) verdicts we need in steps 1 and 3.
  const safety = evaluateSafety(scanRequest, options.projectPath)

  // ── 1) DENY (safety denylist) on the WHOLE string — highest priority ──
  if (safety.decision === 'reject') {
    return {
      outcome: 'DENY',
      reason: `tierD:deny:${safety.reason}`,
      rule: 'deny',
    }
  }

  // ── 1a) rules-guard: a session must not change its own approval rules ──
  //   `smon allow <write>` or writes to ~/.ist/smon|sbot (bash segments,
  //   Write/Edit file_path). Runs before autoApproveRules so a broad allow rule
  //   (e.g. '^smon ') can never approve it.
  const guard = rulesGuardVerdict(scanRequest, {
    home: options.home,
    realpath: options.session?.realpath,
    permissionConfig: (options as GateOptions).permissionConfig,
  })
  if (guard?.kind === 'deny') {
    return { outcome: 'DENY', reason: `tierD:deny:rules-guard:${guard.label}`, rule: 'deny' }
  }

  // ── 1a') passbook reach:'whole' entries on the whole request text ──
  const pbWhole = request.target ? judgePass(options, { text: request.target, whole: true }) : null
  if (pbWhole?.effect === 'block') return passVerdict(pbWhole)

  // ── 1b') built-in fleet messaging (imessenger / isesh) ──
  const mv = messagingVerdict(request, options)
  if (mv && 'outcome' in mv) return mv
  const flatSegments = mv && 'segments' in mv ? mv.segments : undefined

  // ── 1c) sensitive path (D9) — computed here, applied after the segment DENY
  //   pass so a dangerous command still escalates as DENY (critical).
  //   A glob-only hit (sbot dotglob FP, see routeSensitive) on a command that
  //   only writes inside the session's own scratchpad (owner decision B) is
  //   dropped: `rm -rf $SP/wt/*` cannot reach a secret outside it. Literal
  //   hits (`cp ~/.npmrc $SP/`) are kept.
  const sensitiveRaw = sensitiveOperand(scanRequest, options.home ?? homedir())
  const sensitive = sensitiveRaw && request.type === 'bash' &&
    routeSensitive(sensitiveRaw, request.target as string).route === 'bot' &&
    scratchpadOnly(request.target as string, options)
    ? null
    : sensitiveRaw
  // ── 1d) undeterminable (QA 1002 LOW) — sbot could not judge the command
  //   (nested too deep / parser error): a human decides, never a rule/SAFE/bot.
  const undeterminable = request.type === 'bash' && request.target
    ? (() => { const d = findDangerousCommand(scanRequest.target as string); return isUndeterminable(d) ? d : null })()
    : null
  // 'policy' routing: a glob-only sensitive hit (sbot dotglob false positive)
  // goes to the bot instead of the human — still never rule/SAFE-approved.
  const sensitiveRoute = sensitive && options.unparseableRouting === 'policy' && request.type === 'bash'
    ? routeSensitive(sensitive, request.target as string)
    : null
  // rules-guard 'review': with write evidence (unresolved `$VAR` destination)
  // → human; a mere mention (no write evidence) → bot under 'policy' routing
  // (owner 2026-10-09: only real writes are DENY). Never rule/SAFE-approved.
  const guardToBot = guard?.kind === 'review' && !guard.writeEvidence && options.unparseableRouting === 'policy'
  // Label: a glob-only sbot hit is reported as what it is — a glob operand —
  // not as the secret sbot's glob test happened to hit (FP 2026-10-09: 14
  // escalations for `*/.claude/settings*.json` read "secret dir .ssh/").
  const globOnly = sensitive && request.type === 'bash'
    ? routeSensitive(sensitive, request.target as string)
    : null
  const sensitiveLabel = globOnly?.route === 'bot'
    ? `${globOnly.why} — glob operand, not a named secret (bash * never matches dot names)`
    : sensitive
  const botOnlyReason = guardToBot
    ? `tierD:no-match:rules-guard-review:${guard.label}; route=bot(no-write-evidence)`
    : sensitive && sensitiveRoute?.route === 'bot'
      ? `tierD:no-match:sensitive-path:${sensitiveLabel}; route=bot`
      : null
  const humanOnlyReason = guard && !guardToBot
    ? `tierD:no-match:rules-guard-review:${guard.label}`
    : sensitive && sensitiveRoute?.route !== 'bot'
      ? `tierD:no-match:sensitive-path:${sensitiveLabel}`
      : undeterminable ? `tierD:no-match:${undeterminable}` : null

  // ── 1b) bash: segment-level judgment (see segmentCommand.ts) ──
  //   null → single plain command: fall through to legacy steps 2-4.
  const seg = request.type === 'bash' && request.target ? evaluateBashSegments(request, options, flatSegments) : null
  if (seg?.outcome === 'DENY') return seg
  if (humanOnlyReason) {
    return { outcome: 'NO_MATCH', reason: humanOnlyReason, rule: 'none', humanOnly: true }
  }
  if (pbWhole?.effect === 'hold') return passVerdict(pbWhole)
  if (seg?.humanOnly) return seg
  if (botOnlyReason) return { outcome: 'NO_MATCH', reason: botOnlyReason, rule: 'none' }
  // A whole-text pass reaches only commands the segmenter could read (never unparseable).
  if (pbWhole?.effect === 'pass' && seg?.outcome !== 'MATCH' &&
      (request.type !== 'bash' || segmentCommand(request.target as string).ok) &&
      !(seg && /^tierD:no-match:passbook-hold:/.test(seg.reason))) {
    return passVerdict(pbWhole)
  }
  if (seg) return seg

  return evaluateLegacy(safety, request, options)
}

/** Sensitive operand (bash) or file path (read/write/edit), or null. */
function sensitiveOperand(request: PermissionRequest, home: string): string | null {
  const t = request.target
  if (!t) return null
  if (request.type === 'bash') return findSensitivePath(t, home)
  if (request.type === 'read' || request.type === 'write' || request.type === 'edit') {
    return sensitivePathReason(t, home)
  }
  return null
}

/** Legacy whole-string steps 2-4 (autoApproveRules → SAFE → NO_MATCH). */
function evaluateLegacy(
  safety: ReturnType<typeof evaluateSafety>,
  request: PermissionRequest,
  options: TierDOptions
): TierDVerdict {
  // ── 1e') passbook (segment entries) on the single command: block/hold first ──
  const pb = request.target ? judgeSingle(request, options) : null
  if (pb && pb.effect !== 'pass') return passVerdict(pb)

  // ── 1e) owner decision B: writes into the session's OWN scratchpad ──
  //   (after DENY / rules-guard / sensitive-path / unparseable — the caller
  //   only reaches here when none of those fired).
  if (request.type === 'bash' && request.target) {
    const parsed = segmentCommand(request.target)
    if (parsed.ok && parsed.segments.length === 1) {
      const sp = scratchpadWrite(parsed.segments[0], request.target, options)
      if (sp) return { outcome: 'MATCH', reason: `tierD:${sp}`, rule: 'safe' }
    }
  }
  if ((request.type === 'write' || request.type === 'edit') && request.target?.startsWith('/')) {
    const s = options.session
    if (s?.scratchpad && s.realpath &&
        judgeScratchpadTargets([request.target], '', s, { home: options.home, rootAllowed: false }).ok) {
      return { outcome: 'MATCH', reason: `tierD:scratchpad:${request.type}`, rule: 'safe' }
    }
  }

  // ── 2a) passbook pass ──
  if (pb) return passVerdict(pb)

  // ── 2) autoApproveRules (runtime regex) ──
  const matchedRule = options.autoApproveRules?.match(request.target)
  if (matchedRule) {
    return {
      outcome: 'MATCH',
      reason: `tierD:rule:${matchedRule}`,
      rule: 'rule',
    }
  }

  // (RETIRED — M2c) The profile `allowedTools` (Claude tool taxonomy) approval
  // step used to sit here. It has been removed: deterministic auto-approval is
  // regex-only (step 2). A migration hint for requests that allowedTools would
  // have approved is emitted by the Approver on the NO_MATCH path.

  // ── 3) SAFE (safety allowlist) — preserves prior deterministic auto-approve ──
  //   Owner decision B: /tmp as a whole is NOT a free zone. sbot's SAFE path
  //   pattern `/tmp/` would approve a Write/Edit anywhere in /tmp — only the
  //   session's own scratchpad (1e above) is approved without a human.
  const tmpWrite = (request.type === 'write' || request.type === 'edit') &&
    /^Safe path pattern/.test(safety.reason) && /^\/tmp\//.test(request.target ?? '')
  if (safety.decision === 'approve' && !tmpWrite) {
    return {
      outcome: 'MATCH',
      reason: `tierD:safe:${safety.reason}`,
      rule: 'safe',
    }
  }

  // ── 4) NO_MATCH → defer to Tier B (bot) ──
  return {
    outcome: 'NO_MATCH',
    reason: 'tierD:no-match',
    rule: 'none',
  }
}

/**
 * Segment-level judgment for bash commands.
 *
 *   - unparseable (substitution, heredoc, control flow, subshell, background,
 *     unbalanced quotes …) → NO_MATCH (never auto-approve what we can't read).
 *   - any segment hits the remote-write denylist or the safety denylist → DENY.
 *   - compound (≥2 segments): EVERY command segment (cd / bare assignment are
 *     context) must individually MATCH autoApproveRules or SAFE → MATCH;
 *     otherwise NO_MATCH. The whole-string prefix rule path is NOT used for
 *     compound commands (a `^cd ` rule must not approve `cd x && publish`).
 *   - single plain command → null (caller runs the legacy whole-string path).
 */
function evaluateBashSegments(request: PermissionRequest, options: TierDOptions, flatSegments?: Segment[]): TierDVerdict | null {
  const target = request.target as string
  // A producer-flagged truncated command (elided '…', scrolled-off dialog,
  // header/body mismatch) is unjudgeable exactly like an unparseable one.
  // flatSegments: the masked re-read of a command refused only because of
  // message text (messagingVerdict) — judged per segment like a parsed one.
  const parsed = flatSegments
    ? ({ ok: true, segments: flatSegments } as const)
    : (request as MaybeTruncated).truncated === true
      ? ({ ok: false, reason: 'truncated' } as const)
      : segmentCommand(target)
  if (!parsed.ok) {
    const rw = remoteWriteScan(target)
    if (rw) {
      return { outcome: 'DENY', reason: `tierD:deny:remote-write:${rw}(unparseable)`, rule: 'deny' }
    }
    // (FP 1001 d) Legacy whole-string danger text is shown as a LABEL only
    // (not a DENY — that was the false-positive source).
    const looks = legacyDangerText(target)
    const label = looks ? `; dangerous-looking text: /${looks}/` : ''
    // ── P4: command-analyzer — judge what the strict segmenter refused, per segment ──
    if (options.analyzer) {
      const av = evaluateAnalyzed(request, parsed.reason, options)
      if (av) return av
    }
    if (options.unparseableRouting === 'policy') {
      // Owner direction 2026-10-09: only dangerous / uninterpretable → human;
      // the rest is NO_MATCH for the bot (never rule/SAFE-approved).
      const r = routeUnparseable(parsed.reason, target, {
        session: options.session,
        home: options.home,
        permissionConfig: (options as GateOptions).permissionConfig,
      })
      return {
        outcome: 'NO_MATCH',
        reason: `tierD:no-match:unparseable:${parsed.reason}; route=${r.route}(${r.why})${label}`,
        rule: 'none',
        ...(r.route === 'human' ? { humanOnly: true } : {}),
      }
    }
    // 'human' (legacy): we cannot read it, so the bot must not judge it either.
    return {
      outcome: 'NO_MATCH',
      reason: `tierD:no-match:unparseable:${parsed.reason}${label}`,
      rule: 'none',
      humanOnly: true,
    }
  }
  const segments = parsed.segments

  // DENY pass over every segment (remote-write builtin list + sbot denylist).
  for (const s of segments) {
    const rw = remoteWriteMatch(s)
    if (rw) {
      return {
        outcome: 'DENY',
        reason: `tierD:deny:remote-write:${rw}`,
        rule: 'deny',
      }
    }
    const mb = messagingBlock(s)
    if (mb) return { outcome: 'DENY', reason: `tierD:deny:builtin:${mb}`, rule: 'deny' }
    if (s.kind === 'command' && segments.length > 1) {
      const sv = evaluateSafety({ ...request, target: maskDataQuotes(s.text) }, options.projectPath)
      if (sv.decision === 'reject') {
        return {
          outcome: 'DENY',
          reason: `tierD:deny:segment:${sv.reason}`,
          rule: 'deny',
        }
      }
    }
  }

  // passbook block/hold on any command segment (compound only; a single
  // segment is judged on the legacy path).
  if (segments.length > 1) {
    let hold: PassJudgement | null = null
    for (const s of segments) {
      if (s.kind !== 'command') continue
      const j = judgeSegmentPass(s, options)
      if (j?.effect === 'block') return passVerdict(j)
      if (j?.effect === 'hold' && !hold) hold = j
    }
    if (hold) return passVerdict(hold)
  }

  // Single segment (or nothing to judge beyond cd/assign) → legacy path.
  if (segments.length <= 1) return null

  const evidence: string[] = []
  for (const s of segments) {
    if (s.kind === 'cd') { evidence.push('cd'); continue }
    if (s.kind === 'assign') { evidence.push('assign'); continue }
    const e = judgeSegment(s, request, options)
    if (!e) {
      evidence.push(`?:${truncate(s.text, 40)}`)
      return {
        outcome: 'NO_MATCH',
        reason: `tierD:no-match:segments[${evidence.join('|')}]`,
        rule: 'none',
      }
    }
    evidence.push(e)
  }
  return {
    outcome: 'MATCH',
    reason: `tierD:segments[${evidence.join('|')}]`,
    rule: 'segments',
  }
}

/**
 * P4 — a command the strict segmenter refused, analyzed by command-analyzer
 * (precise, heredocExec 'report') and judged per segment (design v2 §4.1):
 *
 *   human-only features (truncated, comment, ansi-c, opaque, sensitive env,
 *   unterminated heredoc) / analyzer refusal → null (legacy unparseable routing)
 *   any segment remote-write / sbot DENY / passbook block   → DENY
 *   a write target the analyzer cannot resolve, or outside the
 *   session's workspace/scratchpad, or protected            → human-only NO_MATCH
 *   a passbook hold on any segment                          → human-only NO_MATCH
 *   shell code run from a heredoc / string (not analyzed)   → human-only NO_MATCH
 *   foreign code run from a heredoc / -c / -e (python3 - <<EOF) → NO_MATCH, bot
 *   every command segment passbook/rule/SAFE/scratchpad     → MATCH
 *   otherwise                                               → NO_MATCH, bot
 */
function evaluateAnalyzed(request: PermissionRequest, reason: string, options: TierDOptions): TierDVerdict | null {
  const target = request.target as string
  if (analyzerHumanOnly(reason, target)) return null
  let a
  try {
    a = options.analyzer!.analyze(target, { mode: 'precise', heredocExec: 'report' })
  } catch {
    return null
  }
  if (!a.ok) return null
  const segs = a.segments as unknown as Array<Segment & AnalyzerSegment>
  const cmds = segs.filter((s) => s.kind === 'command')

  // DENY pass
  for (const s of cmds) {
    const rw = remoteWriteMatch(s)
    if (rw) return { outcome: 'DENY', reason: `tierD:deny:remote-write:${rw}`, rule: 'deny' }
    const sv = evaluateSafety({ ...request, target: s.text }, options.projectPath)
    if (sv.decision === 'reject') return { outcome: 'DENY', reason: `tierD:deny:segment:${sv.reason}`, rule: 'deny' }
    const pj = judgeSegmentPass(s, options)
    if (pj?.effect === 'block') return passVerdict(pj)
  }

  // write targets (redirects incl. loop bodies, tee/cp/mv/install/ln/dd)
  const permissionConfig = (options as GateOptions).permissionConfig
  const paths: string[] = []
  for (const s of cmds) {
    for (const wt of s.writeTargets ?? []) {
      // the CLI's own permission config → DENY (rules-guard level, no passbook pass)
      const pc = wt.path !== null ? permissionConfig?.(wt.path, typeof s.cwd === 'string' ? s.cwd : undefined) : null
      if (pc) return { outcome: 'DENY', reason: `tierD:deny:rules-guard:config-write:${pc}`, rule: 'deny' }
      if (wt.path === null) {
        return { outcome: 'NO_MATCH', reason: `tierD:no-match:analyzed:write-target:unresolved:${wt.word || wt.via}`, rule: 'none', humanOnly: true }
      }
      paths.push(wt.path)
    }
  }
  if (paths.length) {
    // analyzer paths are absolute / ~ / relative to the session cwd → no text cwd
    const w = judgeWriteTargets(paths, '', options.session, options.home ?? homedir(), permissionConfig)
    if (!w.ok) return { outcome: 'NO_MATCH', reason: `tierD:no-match:analyzed:write-target:${w.why}:${w.target}`, rule: 'none', humanOnly: true }
  }

  // passbook hold anywhere → human
  for (const s of cmds) {
    const pj = judgeSegmentPass(s, options)
    if (pj?.effect === 'hold') return passVerdict(pj)
  }

  // code executed from a heredoc / string
  const exec = a.nestedCode.filter((n) => n.kind !== 'substitution' && n.kind !== 'backtick' && n.use !== 'data')
  const shellCode = exec.find((n) => n.lang === 'sh')
  if (shellCode) {
    return { outcome: 'NO_MATCH', reason: `tierD:no-match:analyzed:shell-code:${shellCode.consumer ?? shellCode.kind}`, rule: 'none', humanOnly: true }
  }

  const evidence: string[] = []
  let allMatched = true
  for (const s of segs) {
    if (s.kind === 'cd') { evidence.push('cd'); continue }
    if (s.kind === 'assign') { evidence.push('assign'); continue }
    const e = judgeSegment(s, request, options)
    evidence.push(e ?? `?:${truncate(s.text, 40)}`)
    if (!e) allMatched = false
  }
  const foreign = exec.find((n) => n.lang === 'foreign')
  if (foreign) {
    return {
      outcome: 'NO_MATCH',
      reason: `tierD:no-match:analyzed:exec-code:${foreign.consumer ?? foreign.interpreter ?? foreign.kind}; route=bot; segments[${evidence.join('|')}]`,
      rule: 'none',
    }
  }
  if (!allMatched || !cmds.length) {
    return { outcome: 'NO_MATCH', reason: `tierD:no-match:analyzed[${evidence.join('|')}]`, rule: 'none' }
  }
  return { outcome: 'MATCH', reason: `tierD:analyzed[${evidence.join('|')}]`, rule: 'segments' }
}

/** Judge one command segment: 'rule:<src>' | 'safe:<reason>' | null. */
function judgeSegment(s: Segment, request: PermissionRequest, options: TierDOptions): string | null {
  const sp = scratchpadWrite(s, request.target as string, options)
  if (sp) return sp
  const pj = judgeSegmentPass(s, options)
  if (pj?.effect === 'pass') return `passbook:${pj.entry.id}`
  // built-in fleet messaging (blocks / passbook hold were handled before)
  const mp = messagingProgram(s)
  if (mp && !messagingBlock(s)) return `builtin:${mp}`
  const candidates = [s.text]
  const stripped = commandText(s)
  if (stripped !== s.text && stripped.length > 0) candidates.push(stripped)
  for (const text of candidates) {
    const rule = options.autoApproveRules?.match(text)
    if (rule) return `rule:${rule}`
  }
  for (const text of candidates) {
    const sv = evaluateSafety({ ...request, target: text }, options.projectPath)
    if (sv.decision === 'approve') return `safe:${sv.reason.replace(/^Safe command pattern: /, '')}`
  }
  return null
}

// ─── fetch ───────────────────────────────────────────────────

/**
 * WebFetch permission (owner 2026-10-10): passbook url/domain entries decide —
 * block → DENY, hold → human, pass → MATCH. Anything else (no rule, no /
 * non-http(s) / credential-bearing URL) → human-only: never auto-approved,
 * never handed to the bot.
 */
function evaluateFetch(request: PermissionRequest, options: TierDOptions): TierDVerdict {
  const url = (request.target ?? '').trim()
  if (!url || !parseHttpUrl(url)) {
    return { outcome: 'NO_MATCH', reason: `tierD:no-match:fetch:unsupported-url:${url || 'none'}`, rule: 'none', humanOnly: true }
  }
  const pj = judgePass(options, { text: url, url: true })
  if (pj) return passVerdict(pj)
  return { outcome: 'NO_MATCH', reason: 'tierD:no-match:fetch:no-passbook-rule', rule: 'none', humanOnly: true }
}

// ─── passbook helpers ────────────────────────────────────────

function isView(p: PassbookView | readonly PassEntry[]): p is PassbookView {
  return !Array.isArray(p) && typeof (p as PassbookView).judge === 'function'
}

function judgePass(options: TierDOptions, cmd: { text: string; words?: string[]; whole?: boolean; url?: boolean }): PassJudgement | null {
  const pb = options.passbook
  if (!pb || !isView(pb)) return null
  const ctx = options.analyzer
    ? { ...options.passbookContext, programWords: options.analyzer.programWords }
    : options.passbookContext
  return pb.judge(cmd, ctx)
}

/** A segment's raw text and its assignment-stripped form; strongest wins. */
function judgeSegmentPass(s: Segment, options: TierDOptions): PassJudgement | null {
  if (!options.passbook) return null
  const stripped = commandText(s)
  return strongest(
    judgePass(options, { text: s.text, words: s.words }),
    stripped !== s.text && stripped ? judgePass(options, { text: stripped }) : null,
  )
}

/** The single-command request (non-compound bash, or a read/write/edit path). */
function judgeSingle(request: PermissionRequest, options: TierDOptions): PassJudgement | null {
  if (!options.passbook) return null
  const target = request.target as string
  if (request.type === 'bash') {
    const parsed = segmentCommand(target)
    if (!parsed.ok) return null
    const cmds = parsed.segments.filter((s) => s.kind === 'command')
    if (cmds.length === 1) return judgeSegmentPass(cmds[0], options)
    if (cmds.length === 0) return null
  }
  return judgePass(options, { text: target })
}

function passVerdict(j: PassJudgement): TierDVerdict {
  const id = j.entry.id
  if (j.effect === 'block') return { outcome: 'DENY', reason: `tierD:deny:passbook:${id}`, rule: 'deny', entry: id }
  if (j.effect === 'hold') return { outcome: 'NO_MATCH', reason: `tierD:no-match:passbook-hold:${id}`, rule: 'none', humanOnly: true, entry: id }
  return { outcome: 'MATCH', reason: `tierD:passbook:${id}`, rule: 'rule', entry: id }
}

function truncate(t: string, n: number): string {
  const one = t.replace(/\s+/g, ' ')
  return one.length > n ? `${one.slice(0, n)}…` : one
}

// ─── owner decision B: the session's own scratchpad ─────────────────────────

/** Every target is a real path inside the session's own scratchpad (not protected). */
function allInScratchpad(targets: string[], text: string, options: TierDOptions): boolean {
  if (!targets.length || targets.includes(UNSCANNABLE) || targets.includes('')) return false
  // scratchpad only — a redirect into the repo still needs a human (2026-10-06 rule)
  return judgeScratchpadTargets(targets, text, options.session, { home: options.home }).ok
}

/** Every command segment (cd / assignments are context) is a scratchpadWrite. */
function scratchpadOnly(text: string, options: TierDOptions): boolean {
  if (!options.session?.scratchpad || !options.session.realpath) return false
  const parsed = segmentCommand(text)
  if (!parsed.ok) return false
  const cmds = parsed.segments.filter((s) => s.kind === 'command')
  return cmds.length > 0 && cmds.every((s) => scratchpadWrite(s, text, options) !== null)
}

/** Programs whose every write lands on their operands (see scratchpadWrite). */
const SP_ALL_OPERANDS = new Set(['rm', 'rmdir', 'mkdir', 'touch', 'tee', 'truncate'])

/**
 * 'scratchpad:<bin>' when this command segment only writes inside the
 * session's own scratchpad: rm / rmdir / mkdir / touch / tee / truncate with
 * every operand there, cp with the destination there, mv with every operand
 * there; plus any redirect there. Never ln / install / rsync (symlinks could
 * point out of it). rm operands must not end in '/' and a glob is allowed only
 * in the last component (and not a dot-glob: `.*` would include `..`).
 */
export function scratchpadWrite(s: Segment, text: string, options: TierDOptions): string | null {
  if (!options.session?.scratchpad || !options.session.realpath || s.kind !== 'command') return null
  const w = stripWrappers(s.words)
  if (!w.length) return null
  const bin = w[0].replace(/^.*\//, '')
  const args = w.slice(1).filter((a) => !/[<>]/.test(a))
  let endOpts = false
  const ops: string[] = []
  let tdir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!endOpts && a === '--') { endOpts = true; continue }
    if (!endOpts && (a === '-t' || a === '--target-directory')) { tdir = args[++i]; continue }
    if (!endOpts && a.startsWith('--target-directory=')) { tdir = a.slice(19); continue }
    if (!endOpts && a.startsWith('-') && a.length > 1) continue
    ops.push(a)
  }
  let targets: string[]
  if (SP_ALL_OPERANDS.has(bin)) targets = ops
  else if (bin === 'mv') targets = tdir ? [...ops, tdir] : ops
  else if (bin === 'cp') targets = tdir ? [tdir] : ops.length >= 2 ? [ops[ops.length - 1]] : []
  else return null
  if (!targets.length) return null
  if (bin === 'rm' && targets.some((t) => t.endsWith('/'))) return null // `rm -rf link/` follows the link
  const redir = outputRedirectTargets(s.text)
  if (redir.includes(UNSCANNABLE) || redir.includes('')) return null
  const rootAllowed = bin === 'mkdir' || bin === 'touch'
  if (!judgeScratchpadTargets(targets, text, options.session, { home: options.home, rootAllowed }).ok) return null
  if (redir.length && !judgeScratchpadTargets(redir, text, options.session, { home: options.home }).ok) return null
  return `scratchpad:${bin}`
}
