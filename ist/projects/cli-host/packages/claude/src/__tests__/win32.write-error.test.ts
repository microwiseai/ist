/** (B) a write error mid-launch removes the temp dir before rethrowing. */
import { describe, it, expect, vi } from 'vitest'

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    writeFileSync: (file: unknown, ...rest: unknown[]) => {
      if (String(file).endsWith('settings.json')) throw new Error('EIO: simulated')
      return (real.writeFileSync as (...a: unknown[]) => void)(file, ...rest)
    }
  }
})

describe('win32 write error', () => {
  it('second file fails → whole dir removed, error rethrown, nothing tracked', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { ClaudeCliHost } = await import('../ClaudeCliHost')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-err-'))
    try {
      const h = new ClaudeCliHost({ platform: 'win32', tmpRoot: root })
      expect(() =>
        h.buildArgs({ sessionId: 's', profile: { name: 't', systemPrompt: 'P', permissions: { allow: ['Read'] } } })
      ).toThrow(/EIO: simulated/)
      expect(fs.readdirSync(root)).toEqual([])
      expect(h.getTempDirs()).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
