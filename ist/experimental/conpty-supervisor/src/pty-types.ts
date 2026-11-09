/**
 * Injected pty-module contract (a structural subset of `node-pty`).
 *
 * The Supervisor NEVER imports node-pty directly — it receives an IPtyModule. This is the
 * key seam (owner directive): the OS-agnostic core logic (registry, screen buffers, protocol,
 * kill orchestration) is exercised on Linux with real node-pty (forkpty) OR a FakePtyModule,
 * while Windows node.exe validates only the ConPTY-specific edges. See architecture/README.md.
 */

export interface IPtyForkOptions {
  name?: string
  cols?: number
  rows?: number
  cwd?: string
  env?: Record<string, string>
  /** node-pty Windows knobs — ignored by non-win pty modules. */
  useConpty?: boolean
  useConptyDll?: boolean
}

export interface IPty {
  readonly pid: number
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export interface IPtyModule {
  spawn(file: string, args: string[] | string, options: IPtyForkOptions): IPty
}

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const nodeRequire = createRequire(import.meta.url)

/**
 * Where node-pty came from:
 *   - 'module' : regular resolution (`node_modules/node-pty` — dev/test installs, or a consumer
 *                that installed node-pty itself)
 *   - 'vendor' : win32 runtime shipped inside this package (`vendor/node-pty`, D14). The GitLab
 *                registry drops optionalDependencies, so this is what a registry install uses.
 */
export type NodePtySource = 'module' | 'vendor'

/** The node-pty version vendored at publish (must equal the exact devDependency). */
export const NODE_PTY_VERSION = '1.1.0'

let loadedFrom: { source: NodePtySource; path: string } | undefined
/** Diagnostics: which source the last successful loadNodePty() used. */
export function nodePtyOrigin(): { source: NodePtySource; path: string } | undefined {
  return loadedFrom
}

/** `vendor/node-pty` next to `dist/` (works from both dist/ and src/ — both are one level down). */
export function vendorNodePtyDir(): string {
  return fileURLToPath(new URL('../vendor/node-pty/', import.meta.url))
}

function tryModule(): { mod: IPtyModule; path: string } {
  return { mod: nodeRequire('node-pty') as IPtyModule, path: nodeRequire.resolve('node-pty') }
}

function tryVendor(): { mod: IPtyModule; path: string } {
  const dir = vendorNodePtyDir()
  if (!existsSync(join(dir, 'package.json'))) throw new Error(`no vendored node-pty at ${dir}`)
  return { mod: nodeRequire(dir) as IPtyModule, path: dir }
}

/**
 * Lazily load the real node-pty. Kept out of module top-level so importing the Supervisor
 * on a machine without node-pty built (or on the Linux consumer path) never fails.
 * Uses createRequire because this package is ESM ("type": "module").
 *
 * Order (D14): installed `node-pty` module → vendored win32 runtime (win32 only; the vendor folder
 * has win32-x64/arm64 prebuilds only). Nothing is downloaded or built at runtime.
 * Diagnostics: IST_NODE_PTY_SOURCE=module|vendor forces exactly one source.
 */
export function loadNodePty(): IPtyModule {
  const forced = (process.env.IST_NODE_PTY_SOURCE ?? 'auto').trim().toLowerCase()
  const order: NodePtySource[] =
    forced === 'module' || forced === 'vendor'
      ? [forced]
      : process.platform === 'win32'
        ? ['module', 'vendor']
        : ['module']
  const loaders: Record<NodePtySource, () => { mod: IPtyModule; path: string }> = {
    module: tryModule,
    vendor: tryVendor,
  }
  const errors: string[] = []
  for (const source of order) {
    try {
      const { mod, path } = loaders[source]()
      loadedFrom = { source, path }
      return mod
    } catch (e) {
      errors.push(`${source}: ${(e as Error).message}`)
    }
  }
  throw new Error(`node-pty not loadable (${errors.join(' | ')})`)
}
