/**
 * smon pass migrate [--dry-run] — old rule files → passbook (passbook-design §8).
 *
 *   sources: ~/.ist/smon/allow-patterns.json (v1 patterns / v2 rules)
 *            ~/.ist/sbot/config.json safePatterns (→ fleet pass) / dangerousPatterns (→ fleet block)
 *   writes : passbook.json (merged with what is there), migration-report-<ts>.md,
 *            allow-patterns.json → backups/allow-patterns-<ts>.json + allow-patterns.json.MIGRATED pointer.
 *   sbot config is left in place (sbot still reads its overrides until gate integration).
 *
 * --dry-run prints the report and writes nothing (any caller). A real run is
 * owner-terminal only. Unreadable sources abort (never move what we could not read).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { emit, resolveWriter, type PassDeps, type PassResult } from './pass.js'
import { allowFileSources, entryNote, holdRecommended, planMigration, renderReport, sbotConfigSources, type MigrationSource, type ReportItem } from '../passbook/migrate.js'
import { backupDir, loadPassbook, newEntryId, passbookPath, savePassbook } from '../passbook/store.js'
import type { PassEntry } from '../passbook/model.js'

export interface MigrateDeps extends PassDeps {
  /** Default: <home>/.ist/sbot/config.json */
  sbotConfigPath?: string
}

export function allowPatternsPath(home: string): string {
  return join(home, '.ist', 'smon', 'allow-patterns.json')
}

export const MIGRATED_SUFFIX = '.MIGRATED'

function readJson(path: string): { data?: unknown; error?: string } {
  if (!existsSync(path)) return {}
  try {
    return { data: JSON.parse(readFileSync(path, 'utf-8')) }
  } catch (e) {
    return { error: `${path}: unreadable (${e instanceof Error ? e.message : String(e)})` }
  }
}

function fail(code: number, ...err: string[]): PassResult {
  return { code, out: [], err }
}

export function runPassMigrate(o: { dryRun?: boolean }, deps: MigrateDeps = {}): PassResult {
  const home = deps.home ?? homedir()
  const now = deps.now ?? new Date()
  const dryRun = o.dryRun === true

  if (!dryRun) {
    const w = resolveWriter('smon pass migrate', deps)
    if ('error' in w) return w.error
    if (w.writer.kind !== 'owner') return fail(1, "Error: 'smon pass migrate' is owner-terminal only (--dry-run works anywhere).")
  }

  const allowPath = allowPatternsPath(home)
  const sbotPath = deps.sbotConfigPath ?? join(home, '.ist', 'sbot', 'config.json')
  const allow = readJson(allowPath)
  const sbot = readJson(sbotPath)
  if (allow.error) return fail(1, `Error: ${allow.error} — nothing migrated`)
  if (sbot.error) return fail(1, `Error: ${sbot.error} — nothing migrated`)
  const file = loadPassbook(home)
  if (file.error) return fail(1, `Error: ${file.path}: ${file.error} — nothing migrated`)

  const unsupported: ReportItem[] = []
  const sources: MigrationSource[] = [
    ...(allow.data !== undefined ? allowFileSources(allow.data, unsupported) : []),
    ...(sbot.data !== undefined ? sbotConfigSources(sbot.data) : []),
  ]
  if (allow.data === undefined && existsSync(allowPath + MIGRATED_SUFFIX) && sources.length === 0) {
    return { code: 0, out: [`Already migrated (${allowPath + MIGRATED_SUFFIX}); nothing to do.`], err: [] }
  }
  const plan = planMigration(sources, file.entries, now)
  plan.unsupported.push(...unsupported)
  const at = now.toISOString()
  const report = renderReport(plan, {
    dryRun,
    at,
    files: { allow: allow.data !== undefined ? allowPath : undefined, sbot: sbot.data !== undefined ? sbotPath : undefined, passbook: passbookPath(home) },
  })
  if (dryRun) return { code: 0, out: [report], err: [] }

  // ── write ──
  const taken = file.entries.map((e) => e.id)
  const added: PassEntry[] = plan.entries.map((p) => {
    const id = newEntryId(taken)
    taken.push(id)
    const e: PassEntry = { id, scope: p.scope, effect: p.effect, match: p.match, by: p.by, at: p.at, from: p.from }
    const note = entryNote(p)
    if (note) e.note = note
    return e
  })
  try {
    savePassbook(file, [...file.entries, ...added], home, now)
  } catch (e) {
    return fail(1, `Error: ${e instanceof Error ? e.message : String(e)}`)
  }
  const stamp = at.replace(/[:.]/g, '-')
  const reportPath = join(home, '.ist', 'smon', `migration-report-${stamp}.md`)
  writeFileSync(reportPath, report + '\n')
  const out = [`Migrated: ${added.length} entries added to ${passbookPath(home)} (${plan.entries.filter((e) => holdRecommended(e.flags)).length} hold recommended — still pass until you decide).`, `Report: ${reportPath}`]
  if (allow.data !== undefined) {
    mkdirSync(backupDir(home), { recursive: true })
    const backup = join(backupDir(home), `allow-patterns-${stamp}.json`)
    renameSync(allowPath, backup)
    writeFileSync(allowPath + MIGRATED_SUFFIX, JSON.stringify({ migratedTo: passbookPath(home), backup, report: reportPath, at }, null, 2) + '\n')
    out.push(`Old file moved to ${backup} (pointer: ${allowPath + MIGRATED_SUFFIX}).`)
  }
  if (sbot.data !== undefined) out.push(`${sbotPath} left in place (sbot still reads its overrides until the gate integration).`)
  out.push('Restart running smon watch daemons so they load the passbook (smon stop … && smon watch …).')
  return { code: 0, out, err: [] }
}

export function registerMigrateCommand(pass: Command): void {
  pass
    .command('migrate')
    .description('Import the old rule file and sbot config overrides into the passbook (owner terminal; --dry-run prints the report only)')
    .option('--dry-run', 'Print the migration report; write nothing', false)
    .action((o: { dryRun?: boolean }) => emit(runPassMigrate(o)))
}
