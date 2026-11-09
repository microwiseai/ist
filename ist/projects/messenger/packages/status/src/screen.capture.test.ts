/**
 * v0.5.0-beta.4: capturePaneText is capturePaneRaw + stripDim. execFile is
 * mocked — no tmux server is touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const execFileMock = vi.fn()
vi.mock('child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}))

import { capturePaneRaw, capturePaneText, stripDim } from './screen'

const RAW = 'hello \x1b[2mghost text\x1b[0m world\n\x1b[1m❯ 1. Yes\x1b[0m\n'

describe('capturePaneText = capturePaneRaw + stripDim', () => {
  beforeEach(() => {
    execFileMock.mockReset()
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(null, RAW, ''))
  })

  it('calls tmux with the same argv and default timeout as capturePaneRaw', async () => {
    await capturePaneText('s1')
    await capturePaneRaw('s1')
    expect(execFileMock).toHaveBeenCalledTimes(2)
    const expected = ['tmux', ['capture-pane', '-p', '-e', '-t', '=s1:'], { timeout: 2000 }]
    expect(execFileMock.mock.calls[0].slice(0, 3)).toEqual(expected)
    expect(execFileMock.mock.calls[1].slice(0, 3)).toEqual(expected)
  })

  it('passes a custom timeout through', async () => {
    await capturePaneText('s2', 500)
    expect(execFileMock.mock.calls[0][2]).toEqual({ timeout: 500 })
  })

  it('returns stripDim(raw)', async () => {
    const raw = await capturePaneRaw('s1')
    const text = await capturePaneText('s1')
    expect(raw).toBe(RAW)
    expect(text).toBe(stripDim(RAW))
    expect(text).not.toContain('ghost text')
    expect(text).toContain('❯ 1. Yes')
  })

  it('rejects with the execFile error', async () => {
    const err = new Error('no server')
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => cb(err, '', ''))
    await expect(capturePaneText('s1')).rejects.toBe(err)
  })
})
