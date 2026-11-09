/** launch-files (C8): optional adapter hooks — sync/async, failure → release + launch error. */
import { describe, it, expect, vi } from 'vitest'
import { ensureAdapterLaunchFiles, releaseAdapterTempFiles } from './launch-files'

describe('ensureAdapterLaunchFiles', () => {
  it('adapter without the hook (or no adapter) → no-op', async () => {
    await expect(ensureAdapterLaunchFiles({}, 'id')).resolves.toBeUndefined()
    await expect(ensureAdapterLaunchFiles(undefined, 'id')).resolves.toBeUndefined()
  })

  it('awaits an async hook and accepts a sync one, with the given id', async () => {
    const seen: string[] = []
    await ensureAdapterLaunchFiles({ ensureLaunchFiles: async (id) => void seen.push(`a:${id}`) }, 'k1')
    await ensureAdapterLaunchFiles({ ensureLaunchFiles: (id) => void seen.push(`s:${id}`) }, 'k2')
    expect(seen).toEqual(['a:k1', 's:k2'])
  })

  it('failure (sync throw or rejection) → releaseTempFiles(id), then a launch error with cause', async () => {
    for (const ensureLaunchFiles of [
      () => {
        throw new Error('boom')
      },
      async () => {
        throw new Error('boom')
      },
    ]) {
      const releaseTempFiles = vi.fn()
      const p = ensureAdapterLaunchFiles({ ensureLaunchFiles, releaseTempFiles }, 'k3')
      await expect(p).rejects.toThrow(/Launch failed: .*\(boom\)/)
      await p.catch((e) => expect((e as { cause?: Error }).cause?.message).toBe('boom'))
      expect(releaseTempFiles).toHaveBeenCalledWith('k3')
    }
  })
})

describe('releaseAdapterTempFiles', () => {
  it('no hook / no id → no call', async () => {
    const releaseTempFiles = vi.fn()
    await releaseAdapterTempFiles({}, 'k')
    await releaseAdapterTempFiles({ releaseTempFiles }, undefined)
    expect(releaseTempFiles).not.toHaveBeenCalled()
  })

  it('awaits the hook; a failure is warned, never thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let done = false
    await releaseAdapterTempFiles({ releaseTempFiles: async () => void (done = true) }, 'k')
    expect(done).toBe(true)
    await expect(releaseAdapterTempFiles({ releaseTempFiles: () => Promise.reject(new Error('busy')) }, 'k')).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toMatch(/busy/)
    warn.mockRestore()
  })
})
