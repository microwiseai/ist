/**
 * Passbook provider — what the approval gate gets per session (smon-approval
 * TierDOptions.passbook / identity / passbookContext):
 *
 *   passbook  = viewFor(entries, identity), where entries =
 *               built-in protection HOLDs (passbook/protect.ts: commands that change
 *               approval rules; always present, even when passbook.json is unreadable) +
 *               ~/.ist/smon/passbook.json (hot-reloaded on mtime change, checked at most
 *               every `checkMs`) + the old allow-patterns.json patterns as FLEET PASS
 *               entries (smon-approval passEntriesFromPatterns; case-insensitive like before)
 *   identity  = { name, profile, manager } from isesh metadata (rules/sessionContext, cached)
 *   context   = hashFile (sha256 of a script, for `script:…#sha256` entries) + managerOf
 *
 * Fail-closed: an unreadable passbook contributes NO entries (no pass, and its
 * blocks cannot apply either — the built-in safety lines still do); the last good
 * load is NOT kept, so a broken file never keeps granting passes.
 */
import { createHash } from 'crypto'
import { existsSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { passEntriesFromPatterns, viewFor, type PassEntry as ApprovalEntry, type PassbookView, type SessionIdentity } from '@ist/smon-approval'
import { loadPassbook, passbookPath } from './store.js'
import type { PassEntry } from './model.js'
import { allAllowRegexes, loadRuleFile } from '../rules/store.js'
import { createSessionContextResolver } from '../rules/sessionContext.js'
import { protectedEntries } from './protect.js'

export interface PassbookForSession {
  passbook: PassbookView
  identity: SessionIdentity
  passbookContext: { hashFile: (absPath: string) => string | null; managerOf: (session: string) => string | undefined }
}

export interface ProviderOptions {
  home?: string
  now?: () => number
  /** How often the files' mtimes are checked (default 2 s). */
  checkMs?: number
  /** Identity cache TTL (default 15 s, the watch reload period). */
  identityTtlMs?: number
  /** Include allow-patterns.json as fleet pass entries (default true). */
  includeLegacy?: boolean
  identityOf?: (session: string) => SessionIdentity
  hashFile?: (absPath: string) => string | null
}

export function sha256File(absPath: string): string | null {
  try { return createHash('sha256').update(readFileSync(absPath)).digest('hex') } catch { return null }
}

function mtimeOf(path: string): number | null {
  try { return existsSync(path) ? statSync(path).mtimeMs : null } catch { return null }
}

export class PassbookProvider {
  private readonly home: string
  private readonly now: () => number
  private readonly checkMs: number
  private readonly includeLegacy: boolean
  private readonly identityOf: (s: string) => SessionIdentity
  private readonly hashFile: (p: string) => string | null
  private lastCheck = -Infinity
  private stamp = ''
  private all: ApprovalEntry[] = []
  /** Last load problem (unreadable passbook / rule file), for status / explain. */
  error: string | null = null
  reloads = 0

  constructor(o: ProviderOptions = {}) {
    this.home = o.home ?? homedir()
    this.now = o.now ?? Date.now
    this.checkMs = o.checkMs ?? 2_000
    this.includeLegacy = o.includeLegacy ?? true
    const resolver = createSessionContextResolver({ home: this.home, ttlMs: o.identityTtlMs ?? 15_000, now: this.now })
    this.identityOf = o.identityOf ?? ((s) => resolver(s))
    this.hashFile = o.hashFile ?? sha256File
  }

  /** Every entry the gate sees (passbook + legacy fleet pass), reloaded when a file changed. */
  entries(): ApprovalEntry[] {
    const t = this.now()
    if (t - this.lastCheck >= this.checkMs) {
      this.lastCheck = t
      const legacyPath = `${this.home}/.ist/smon/allow-patterns.json`
      const stamp = `${mtimeOf(passbookPath(this.home))}|${this.includeLegacy ? mtimeOf(legacyPath) : '-'}`
      if (stamp !== this.stamp) {
        this.stamp = stamp
        this.reload()
      }
    }
    return this.all
  }

  private reload(): void {
    this.reloads++
    const errors: string[] = []
    const pb = loadPassbook(this.home)
    const own: ApprovalEntry[] = pb.error ? [] : pb.entries.map(toApprovalEntry)
    if (pb.error) errors.push(`${pb.path}: ${pb.error}`)
    let legacy: ApprovalEntry[] = []
    if (this.includeLegacy) {
      const f = loadRuleFile(this.home)
      if (f.error) errors.push(`${f.path}: ${f.error}`)
      else legacy = passEntriesFromPatterns(allAllowRegexes(f.rules))
    }
    // built-in protection holds first, and kept even when the passbook is unreadable
    this.all = [...protectedEntries(), ...own, ...legacy]
    this.error = errors.length ? errors.join('; ') : null
  }

  /** Gate options for one session. */
  forSession(session: string): PassbookForSession {
    let identity: SessionIdentity
    try { identity = this.identityOf(session) } catch { identity = { name: session } }
    return {
      passbook: viewFor(this.entries(), identity),
      identity,
      passbookContext: {
        hashFile: this.hashFile,
        managerOf: (s) => { try { return this.identityOf(s).manager } catch { return undefined } },
      },
    }
  }
}

/** smon-cli in-memory entry → smon-approval entry (same shape; scope objects agree). */
export function toApprovalEntry(e: PassEntry): ApprovalEntry {
  return { ...e, from: e.from ?? null } as unknown as ApprovalEntry
}
