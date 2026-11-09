/**
 * SessionRegistry — persistent registry of decoupled session hosts (R4 / PoC method C+persist).
 *
 * The win32 survival model splits the old single daemon into a ROUTER + one detached HOST process
 * per session (each host owns a single node-pty and serves its own pipe). The router keeps only a
 * lightweight registry: name → { pipe, hostPid, meta }. Persisting it to
 * %LOCALAPPDATA%\ist\supervisor\sessions.json lets a RESTARTED router REATTACH to hosts that
 * survived its death (ping each host pipe; keep the live ones, drop stale entries).
 *
 * This module is OS-agnostic and fully DI'd (store + ping injected) so the survival LOGIC is unit-
 * tested on Linux. The real cross-process survival is a Windows property (validated by detector).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SessionMeta } from './protocol.js'

export interface RegistryEntry {
  name: string
  /** The host's own control pipe (\\.\pipe\ist-sess-<name> on win32; a unix socket on POSIX). */
  pipe: string
  /** PID of the detached host process that owns the pty. */
  hostPid: number
  meta: SessionMeta
  createdAt: string
}

/** Pluggable persistence (default = JSON file; tests inject an in-memory store). */
export interface RegistryStore {
  load(): RegistryEntry[]
  save(entries: RegistryEntry[]): void
}

/**
 * Default registry file location. win32: %LOCALAPPDATA%\ist\supervisor\sessions.json.
 * POSIX (dev/test): <tmpdir>/ist-supervisor/sessions.json.
 */
export function defaultRegistryPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'ist', 'supervisor', 'sessions.json')
  }
  return path.join(os.tmpdir(), 'ist-supervisor', 'sessions.json')
}

/** JSON-file store. Tolerant: a missing/corrupt file loads as an empty registry (never throws). */
export class FileRegistryStore implements RegistryStore {
  constructor(readonly file: string = defaultRegistryPath()) {}
  load(): RegistryEntry[] {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as RegistryEntry[]) : []
    } catch {
      return []
    }
  }
  save(entries: RegistryEntry[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    // atomic-ish: write temp then rename (avoids a torn file if the router dies mid-write)
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2))
    fs.renameSync(tmp, this.file)
  }
}

/** In-memory registry backed by a RegistryStore; persists on every mutation. */
export class SessionRegistry {
  private entries = new Map<string, RegistryEntry>()

  constructor(private readonly store: RegistryStore = new FileRegistryStore()) {
    for (const e of store.load()) this.entries.set(e.name, e)
  }

  has(name: string): boolean {
    return this.entries.has(name)
  }
  get(name: string): RegistryEntry | undefined {
    return this.entries.get(name)
  }
  all(): RegistryEntry[] {
    return [...this.entries.values()]
  }

  add(entry: RegistryEntry): void {
    this.entries.set(entry.name, entry)
    this.persist()
  }
  remove(name: string): void {
    if (this.entries.delete(name)) this.persist()
  }
  rename(oldName: string, newName: string): void {
    const e = this.entries.get(oldName)
    if (!e) return
    this.entries.delete(oldName)
    e.name = newName
    e.meta = { ...e.meta, name: newName }
    this.entries.set(newName, e)
    this.persist()
  }

  /**
   * REATTACH: ping every persisted host; keep the live ones, drop the stale. Returns the set that
   * survived (already re-adopted). This is what makes a router restart recover sessions instead of
   * losing them.
   */
  async reattach(ping: (entry: RegistryEntry) => Promise<boolean>): Promise<RegistryEntry[]> {
    const alive: RegistryEntry[] = []
    for (const e of [...this.entries.values()]) {
      let ok = false
      try {
        ok = await ping(e)
      } catch {
        ok = false
      }
      if (ok) alive.push(e)
      else this.entries.delete(e.name)
    }
    this.persist()
    return alive
  }

  private persist(): void {
    try {
      this.store.save([...this.entries.values()])
    } catch {
      /* persistence best-effort; never crash the router on a write failure */
    }
  }
}
