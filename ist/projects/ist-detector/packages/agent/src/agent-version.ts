/**
 * Agent / snapshot version reporting.
 *
 * The agent reports its own package version (and, when discoverable, the
 * installed IST snapshot) on register so the server/dashboard can tell which
 * hosts run an outdated agent (N-1 / older) and prompt an update.
 *
 * Sources:
 * - agentVersion:    this package's package.json `version` (shipped in the
 *                    npm tarball; resolved relative to this module, which sits
 *                    one level below the package root in both src/ and dist/).
 * - snapshotVersion/ snapshot CLI install record
 *   snapshotName:    `~/.config/ist-snapshot/current.json` ({ name, version }),
 *                    written by `snapshot install`. Override the path with
 *                    IST_SNAPSHOT_CURRENT_FILE (tests / non-default layouts).
 *
 * Fail-soft: any read/parse error yields `undefined` for that field (the field
 * is then omitted from the payload — servers treat absence as "unknown/legacy").
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface AgentVersionInfo {
  agentVersion?: string
  snapshotVersion?: string
  snapshotName?: string
}

const PACKAGE_JSON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')

let cachedAgentVersion: string | undefined | null = null

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * This agent's package version. Memoized for the default path (the installed
 * package does not change under a running process).
 */
export function getAgentVersion(packageJsonPath?: string): string | undefined {
  if (packageJsonPath) return nonEmptyString(readJson(packageJsonPath)?.version)
  if (cachedAgentVersion === null) {
    cachedAgentVersion = nonEmptyString(readJson(PACKAGE_JSON_PATH)?.version)
  }
  return cachedAgentVersion
}

/** Default location of the snapshot CLI's install record. */
export function defaultSnapshotCurrentFile(): string {
  return (
    nonEmptyString(process.env.IST_SNAPSHOT_CURRENT_FILE) ??
    path.join(os.homedir(), '.config', 'ist-snapshot', 'current.json')
  )
}

/**
 * Installed snapshot { name, version }. Not memoized: the record changes when
 * the user runs `snapshot install`, and register is infrequent.
 */
export function readSnapshotInfo(file: string = defaultSnapshotCurrentFile()): Pick<AgentVersionInfo, 'snapshotVersion' | 'snapshotName'> {
  const rec = readJson(file)
  if (!rec) return {}
  const out: Pick<AgentVersionInfo, 'snapshotVersion' | 'snapshotName'> = {}
  const version = nonEmptyString(rec.version)
  const name = nonEmptyString(rec.name)
  if (version) out.snapshotVersion = version
  if (name) out.snapshotName = name
  return out
}

/** Combined version info for the register payload (undefined fields omitted). */
export function getAgentVersionInfo(opts?: { packageJsonPath?: string; snapshotFile?: string }): AgentVersionInfo {
  const info: AgentVersionInfo = {}
  const agentVersion = getAgentVersion(opts?.packageJsonPath)
  if (agentVersion) info.agentVersion = agentVersion
  return { ...info, ...readSnapshotInfo(opts?.snapshotFile) }
}
