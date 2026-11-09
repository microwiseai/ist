/**
 * Tail repair is best-effort: an I/O failure while repairing must not stop logging
 * (and must not trigger the write-failure warning).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return { ...real, ftruncateSync: vi.fn(() => { throw new Error('EIO') }) }
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EventLog } from '../index.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-rf-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

describe('trailing NUL repair failure', () => {
  it('repair throwing does not stop logging', () => {
    const now = new Date('2026-10-07T10:00:00.000Z')
    const warn = vi.fn()
    const log = new EventLog({ dir, runId: 'R', now: () => now, warn })
    fs.writeFileSync(log.filePath(), Buffer.concat([Buffer.from('x\n'), Buffer.alloc(4)]))
    expect(log.emit('daemon_start', '')).not.toBeNull()
    expect(fs.ftruncateSync).toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(fs.readFileSync(log.filePath(), 'utf8')).toContain('"daemon_start"')
  })
})
