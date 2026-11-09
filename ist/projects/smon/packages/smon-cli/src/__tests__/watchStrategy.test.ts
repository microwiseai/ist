/**
 * Bug 2026-10-09: `smon watch -d` froze the config default strategy into the
 * daemon child's argv (`-s deterministic`), so a restart that copied the argv
 * kept an old default after config.json changed (9 daemons stayed deterministic).
 * Fixed: `-s` reaches the child only when the user gave it; otherwise the child
 * reads config.json at its own start.
 */
import { describe, it, expect } from 'vitest'
import { buildDaemonArgs, resolveStrategy } from '../cli/watch.js'

const base = { interval: '1500', profile: 'sbot', timeout: '40000' }

/** What a child started with `argv` applies, given the config at ITS start (same precedence as the action). */
function childStrategy(argv: string[], configAtChildStart: string | undefined) {
  const i = argv.findIndex((a) => a === '-s' || a === '--strategy')
  return resolveStrategy(i >= 0 ? argv[i + 1] : undefined, configAtChildStart)
}

describe('resolveStrategy', () => {
  it.each([
    ['gate-only', 'gate-then-bot', { strategy: 'gate-only', source: 'explicit' }],
    [undefined, 'gate-then-bot', { strategy: 'gate-then-bot', source: 'config-default' }],
    ['', 'bot-first', { strategy: 'bot-first', source: 'config-default' }],
    [undefined, undefined, { strategy: 'deterministic', source: 'built-in-default' }],
    [undefined, '  ', { strategy: 'deterministic', source: 'built-in-default' }],
  ])('explicit %j, config %j → %j', (explicit, config, want) => {
    expect(resolveStrategy(explicit, config)).toEqual(want)
  })
})

describe('daemon child argv', () => {
  it('config default → no -s in the child argv', () => {
    const args = buildDaemonArgs(['w-*'], 'mgr', { ...base, strategy: 'deterministic', strategySource: 'config-default' })
    expect(args).toEqual(['watch', 'w-*', '-n', 'mgr'])
  })

  it('manager-only self-watch → child argv carries no session, only -n and --self-watch', () => {
    const args = buildDaemonArgs([], 'mgr', { ...base, selfWatch: true, strategy: 'deterministic', strategySource: 'config-default' })
    expect(args).toEqual(['watch', '-n', 'mgr', '--self-watch'])
  })

  it('self-watch from config → not frozen into the child argv (child re-reads config)', () => {
    expect(buildDaemonArgs([], 'mgr', { ...base, selfWatch: true, selfWatchSource: 'config' })).toEqual(['watch', '-n', 'mgr'])
    expect(buildDaemonArgs(['w1'], 'mgr', { ...base, selfWatch: false, selfWatchSource: 'default' })).toEqual(['watch', 'w1', '-n', 'mgr'])
  })

  it('explicit --self-watch / --no-self-watch are forwarded', () => {
    expect(buildDaemonArgs([], 'mgr', { ...base, selfWatch: true, selfWatchSource: 'cli' })).toEqual(['watch', '-n', 'mgr', '--self-watch'])
    expect(buildDaemonArgs(['w1'], 'mgr', { ...base, selfWatch: false, selfWatchSource: 'cli' })).toEqual(['watch', 'w1', '-n', 'mgr', '--no-self-watch'])
  })

  it('built-in default → no -s either', () => {
    expect(buildDaemonArgs(['w1'], 'mgr', { ...base, strategy: 'deterministic', strategySource: 'built-in-default' })).not.toContain('-s')
  })

  it('explicit -s is kept', () => {
    const args = buildDaemonArgs(['w1'], 'mgr', { ...base, strategy: 'bot-first', strategySource: 'explicit' })
    expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', 'bot-first'])
  })

  it('regression: argv copied at restart follows the CURRENT config default', () => {
    // launched while config said deterministic
    const argv = buildDaemonArgs(['w-*'], 'mgr', { ...base, ...((s) => ({ strategy: s.strategy, strategySource: s.source }))(resolveStrategy(undefined, 'deterministic')) })
    // owner changes config, a restart reuses the same argv
    expect(childStrategy(argv, 'gate-then-bot')).toEqual({ strategy: 'gate-then-bot', source: 'config-default' })
  })

  it('an explicit -s survives the restart regardless of config', () => {
    const argv = buildDaemonArgs(['w-*'], 'mgr', { ...base, strategy: 'gate-only', strategySource: 'explicit' })
    expect(childStrategy(argv, 'gate-then-bot')).toEqual({ strategy: 'gate-only', source: 'explicit' })
  })

  it.each([
    ['--escalation-detail', 'escalationDetail', 'escalationDetailSource', 'full', ['config', 'default']],
    ['--server', 'server', 'serverSource', 'http://127.0.0.1:3790', ['config', 'default']],
    ['--approver-cli', 'approverCli', 'approverCliSource', 'codex', ['config']],
  ] as const)('%s: passed only when typed (source cli), never a config/default value', (flag, key, sourceKey, value, others) => {
    const typed = buildDaemonArgs(['w1'], 'mgr', { ...base, [key]: value, [sourceKey]: 'cli' })
    expect(typed.slice(typed.indexOf(flag), typed.indexOf(flag) + 2)).toEqual([flag, value])
    for (const src of others) {
      expect(buildDaemonArgs(['w1'], 'mgr', { ...base, [key]: value, [sourceKey]: src })).not.toContain(flag)
    }
    // no source recorded → treated as not typed (never frozen)
    expect(buildDaemonArgs(['w1'], 'mgr', { ...base, [key]: value })).not.toContain(flag)
  })

  it('only typed values reach the child (all four together)', () => {
    const args = buildDaemonArgs(['w-*'], 'mgr', {
      ...base,
      strategy: 'gate-then-bot', strategySource: 'config-default',
      escalationDetail: 'prompt', escalationDetailSource: 'default',
      server: 'https://srv', serverSource: 'config',
      approverCli: 'claude', approverCliSource: 'cli',
    })
    expect(args).toEqual(['watch', 'w-*', '-n', 'mgr', '--approver-cli', 'claude'])
  })

  it('notify-only stays notify-only without -s (flag carries it)', () => {
    const args = buildDaemonArgs(['w1'], 'mgr', { ...base, strategy: 'gate-only', strategySource: 'config-default', notifyOnly: true })
    expect(args).toContain('--notify-only')
    expect(args).not.toContain('-s')
  })
})
