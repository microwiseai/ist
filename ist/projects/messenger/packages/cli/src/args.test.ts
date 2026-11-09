import { describe, it, expect } from 'vitest'
import { parseArgs, parseSendArgs, parseApproveArgs, parseCancelArgs } from './args.js'
import { parseApproveKeyArgs } from './approveKey.js'

describe('parseArgs', () => {
  it('rejects unknown --options and names them', () => {
    const r = parseArgs(['a', '--no-wait', '--bogus'], { flags: ['--x'] })
    expect(r).toHaveProperty('error')
    expect((r as { error: string }).error).toContain('Unsupported options: --no-wait, --bogus')
    expect((r as { error: string }).error).toContain('supported: --x')
  })

  it("treats everything after '--' as positional", () => {
    const r = parseArgs(['a', '--', '--no-wait', '--x', 'b'], { flags: ['--x'] })
    expect(r).toEqual({ positional: ['a', '--no-wait', '--x', 'b'], flags: new Set(), values: new Map() })
  })

  it('errors when a value option has no value', () => {
    expect(parseArgs(['--from'], { values: ['--from'] })).toEqual({ error: 'Option --from requires a value' })
  })

  it("leaves single-dash and mid-text '--' tokens alone", () => {
    const r = parseArgs(['-v', 'a--b', 'x --y'])
    expect(r).toMatchObject({ positional: ['-v', 'a--b', 'x --y'] })
  })
})

describe('parseSendArgs', () => {
  it('rejects a trailing --no-wait (real incident) instead of appending it to the message', () => {
    const r = parseSendArgs(['smon-mgr', 'hello', '--no-wait'])
    expect(r).toHaveProperty('error')
    expect((r as { error: string }).error).toContain('--no-wait')
    expect((r as { error: string }).error).toContain('nothing sent')
  })

  it("sends '--' text after the separator", () => {
    expect(parseSendArgs(['w', '--', '--no-wait', 'is', 'not', 'a', 'flag'])).toEqual({
      target: 'w',
      message: '--no-wait is not a flag',
      from: undefined,
      skipVerify: false,
    })
  })

  it('keeps supported options working, in any position', () => {
    expect(parseSendArgs(['--skip-verify', 'w', 'do', 'it', '--from', 'mgr'])).toEqual({
      target: 'w',
      message: 'do it',
      from: 'mgr',
      skipVerify: true,
    })
    expect(parseSendArgs(['w', 'hi'])).toEqual({ target: 'w', message: 'hi', from: undefined, skipVerify: false })
  })

  it("options after '--' are message text, not options", () => {
    expect(parseSendArgs(['w', 'msg', '--', '--skip-verify'])).toMatchObject({ message: 'msg --skip-verify', skipVerify: false })
  })

  it('errors on missing message', () => {
    expect(parseSendArgs(['w'])).toHaveProperty('error')
    expect(parseSendArgs(['w', '--'])).toHaveProperty('error')
  })
})

describe('parseApproveArgs', () => {
  it('rejects an unknown option instead of sending it as the key', () => {
    expect(parseApproveArgs(['w', '--no-wait'])).toHaveProperty('error')
  })
  it('defaults option to 1 and parses --force', () => {
    expect(parseApproveArgs(['w'])).toEqual({ target: 'w', option: '1', force: false })
    expect(parseApproveArgs(['--force', 'w', '2'])).toEqual({ target: 'w', option: '2', force: true })
  })
  it('rejects extra positionals', () => {
    expect(parseApproveArgs(['w', '1', 'extra'])).toHaveProperty('error')
  })
})

describe('parseCancelArgs', () => {
  it('accepts exactly one session, rejects options', () => {
    expect(parseCancelArgs(['w'])).toEqual({ target: 'w' })
    expect((parseCancelArgs(['w', '--no-wait']) as { error: string }).error).toContain('--no-wait')
    expect(parseCancelArgs(['w', 'msg'])).toHaveProperty('error')
  })
})

describe('parseApproveKeyArgs (strict options)', () => {
  it('rejects unknown options instead of silently dropping them', () => {
    expect((parseApproveKeyArgs(['w', 'y', '--no-wait']) as { error: string }).error).toContain('--no-wait')
  })
  it("allows a literal key starting with '--' after the separator", () => {
    expect(parseApproveKeyArgs(['w', '--', '--'])).toEqual({ session: 'w', keys: '--', named: false, withEnter: false })
  })
  it('rejects extra positionals', () => {
    expect(parseApproveKeyArgs(['w', 'y', 'z'])).toHaveProperty('error')
  })
})
