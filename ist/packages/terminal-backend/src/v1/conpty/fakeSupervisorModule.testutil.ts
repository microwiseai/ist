/**
 * Stand-in for `@ist/conpty-supervisor` loaded through ConPtyCore's `supervisorModule` specifier.
 * Mode is chosen by the pipe path: 'old-client' = a ≤0.3 PipeClient WITHOUT hello(); 'unreachable'
 * = connect() rejects (no daemon); anything else = a 0.4 client whose hello() returns protocol 1.
 * No socket, no daemon, no pty.
 */
import { ALL_FEATURES } from './fakeWire.testutil.js'

export const instances: PipeClient[] = []

export class PipeClient {
  readonly path: string
  constructor(opts: { path?: string } = {}) {
    this.path = opts.path ?? 'default'
    instances.push(this)
    if (this.path !== 'old-client') {
      ;(this as unknown as { hello: () => Promise<unknown> }).hello = async () => ({ protocol: 1, features: ALL_FEATURES })
    }
  }
  async connect(): Promise<void> {
    if (this.path === 'unreachable') throw new Error('ENOENT')
  }
  async has(): Promise<boolean> {
    return false
  }
  async list(): Promise<unknown[]> {
    return []
  }
  async sendText(): Promise<void> {}
  close(): void {}
}
