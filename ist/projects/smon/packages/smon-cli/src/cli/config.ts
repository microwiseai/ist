/**
 * config command - Manage smon configuration
 *
 * 설정 파일: ~/.ist/smon/config.json
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { parseEscalationDetail, DEFAULT_ESCALATION_DETAIL } from '@ist/smon-approval'

const CONFIG_FILE = join(homedir(), '.ist', 'smon', 'config.json')

/**
 * Valid Tier B approver CLIs. Shared with watch.ts's `--approver-cli` validation
 * (single source of truth). Unset → isesh default resolution + fallback.
 */
export const KNOWN_APPROVER_CLIS = ['claude', 'codex', 'cursor', 'gemini'] as const

/**
 * Valid `config set strategy` values (WS3 3-level entry tier). The canonical
 * values mirror `--strategy` in watch.ts:
 *   gate-only (L1) | gate-then-bot (L2, recommended) | bot-first (L3)
 * Legacy aliases are still accepted for backward compatibility:
 *   deterministic → gate-only, session/bot → gate-then-bot.
 * (Aliases are normalized to the entry mode at watch time by
 * normalizeStrategyMode, so we accept them here too rather than reject.)
 */
export const KNOWN_STRATEGIES = [
  'gate-only',
  'gate-then-bot',
  'bot-first',
  // notify-only: never send keys (alias of `smon watch --notify-only`)
  'notify-only',
  // legacy aliases (backward compatible)
  'deterministic',
  'session',
  'bot',
] as const

export interface SmonConfig {
  /** 기본 approval 전략 (gate-only | gate-then-bot | bot-first; aliases: deterministic|session|bot) */
  defaultStrategy?: string
  /** 기본 서버 URL 또는 alias (local, remote) */
  defaultServer?: string
  /** Tier B 심판(approver) CLI (claude|codex|cursor|gemini). 미설정 시 isesh 기본. */
  approverCli?: string
  /** 질문 화면 자동 수집 (~/.ist/smon/prompts). 미설정 시 enabled=true. `smon watch --no-prompt-capture`가 우선. */
  promptCapture?: { enabled?: boolean | string; rawTail?: boolean | string }
  /**
   * 에스컬레이션 메시지에 싣는 화면 범위: line | prompt | full | tail:N.
   * 미설정 시 'prompt'. `smon watch --escalation-detail`가 우선.
   */
  escalationDetail?: string
  /**
   * 전역 notify-only 기본값 (true면 watch하는 세션에 키를 절대 보내지 않고 알림만).
   * 우선순위: --notify-only > 세션 마커 smon.notifyOnly > 이 값 > false.
   */
  notifyOnly?: boolean
  /**
   * Long sbot judgment notice: one INFO notice to the manager per prompt once a
   * bot judgment has run this long (ms). 0 = off. Unset → smon-core default (300000 = 5 min).
   * `smon watch --long-judgment-notice <ms>` takes precedence.
   */
  longJudgmentNoticeMs?: number
  /**
   * Self-watch default (true → `smon watch -n <manager>` also watches the manager
   * itself, and `smon watch -n <manager>` with no session runs a manager-only
   * self-watch). Precedence: --self-watch / --no-self-watch > this value > false.
   */
  selfWatch?: boolean
  /**
   * `smon status --stuck`: a 'waiting:judging' session whose sbot judgment has run
   * longer than this (ms) is listed as stuck-judging. 0 = off. Unset → 120000 (2 min).
   */
  judgmentTimeoutMs?: number
  /**
   * `smon status --stuck`: an escalated + delivered prompt still waiting this long (ms)
   * after the escalation is listed as abandoned. 0 = off. Unset → 180000 (3 min).
   */
  abandonedWaitingMs?: number
  /**
   * Self-watch escalation recipient (B2): where a self-watched manager's prompt that
   * the guard blocks / cannot decide (or the approver escalates) is reported.
   * Unset → the manager itself (held until its dialog closes). No built-in default.
   */
  selfWatchEscalateTo?: string
}

/** Default for judgmentTimeoutMs (2 min). */
export const DEFAULT_JUDGMENT_TIMEOUT_MS = 120_000
/** Default for abandonedWaitingMs (3 min). */
export const DEFAULT_ABANDONED_WAITING_MS = 180_000

/** Millisecond config keys handled by parseMs (non-negative integer, 0 = off). */
export const STUCK_MS_KEYS = ['judgmentTimeoutMs', 'abandonedWaitingMs'] as const
export type StuckMsKey = (typeof STUCK_MS_KEYS)[number]
const STUCK_MS_DEFAULTS: Record<StuckMsKey, number> = {
  judgmentTimeoutMs: DEFAULT_JUDGMENT_TIMEOUT_MS,
  abandonedWaitingMs: DEFAULT_ABANDONED_WAITING_MS,
}

export interface StuckThresholds {
  judgmentTimeoutMs: number
  abandonedWaitingMs: number
  /** Where each value came from. */
  source: Record<StuckMsKey, 'config' | 'default'>
  /** Invalid config values (ignored, default used). */
  warnings: string[]
}

/** Effective --stuck thresholds from config (invalid value → default + warning). Pure. */
export function resolveStuckThresholds(config: Pick<SmonConfig, StuckMsKey>): StuckThresholds {
  const out: StuckThresholds = {
    judgmentTimeoutMs: DEFAULT_JUDGMENT_TIMEOUT_MS,
    abandonedWaitingMs: DEFAULT_ABANDONED_WAITING_MS,
    source: { judgmentTimeoutMs: 'default', abandonedWaitingMs: 'default' },
    warnings: [],
  }
  for (const k of STUCK_MS_KEYS) {
    const v = config[k]
    if (v === undefined || v === null) continue
    const ms = parseLongJudgmentNoticeMs(v)
    if (ms === null) {
      out.warnings.push(`ignoring invalid config ${k} "${String(v)}" — using ${STUCK_MS_DEFAULTS[k]}`)
      continue
    }
    out[k] = ms
    out.source[k] = 'config'
  }
  return out
}

/** `smon config get` text for a stuck ms key. Pure. */
export function formatStuckMsValue(config: Pick<SmonConfig, StuckMsKey>, k: StuckMsKey): string {
  return config[k] !== undefined ? String(config[k]) : `${STUCK_MS_DEFAULTS[k]} (default)`
}

/** smon-core's default for longJudgmentNoticeMs (5 min). */
export const DEFAULT_LONG_JUDGMENT_NOTICE_MS = 300_000

/** Parse a non-negative integer millisecond value ('0' = off). null = invalid. Pure. */
export function parseLongJudgmentNoticeMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : null
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null
  return parseInt(value.trim(), 10)
}

/**
 * Effective long-judgment notice threshold: --long-judgment-notice > config > default.
 * An invalid CLI value is an error; an invalid config value warns and falls back.
 */
export function resolveLongJudgmentNotice(
  cliValue: unknown,
  configValue: unknown,
): { ms: number; source: 'cli' | 'config' | 'default'; error?: string; warning?: string } {
  if (cliValue !== undefined && cliValue !== null && cliValue !== '') {
    const ms = parseLongJudgmentNoticeMs(cliValue)
    if (ms === null) return { ms: DEFAULT_LONG_JUDGMENT_NOTICE_MS, source: 'cli', error: `--long-judgment-notice must be a non-negative integer of milliseconds, 0 = off (got "${String(cliValue)}")` }
    return { ms, source: 'cli' }
  }
  if (configValue !== undefined && configValue !== null) {
    const ms = parseLongJudgmentNoticeMs(configValue)
    if (ms !== null) return { ms, source: 'config' }
    return { ms: DEFAULT_LONG_JUDGMENT_NOTICE_MS, source: 'default', warning: `ignoring invalid config longJudgmentNoticeMs "${String(configValue)}" — using ${DEFAULT_LONG_JUDGMENT_NOTICE_MS}` }
  }
  return { ms: DEFAULT_LONG_JUDGMENT_NOTICE_MS, source: 'default' }
}

/** '300000ms (5 min)' / '0 (off)'. Pure. */
export function formatLongJudgmentNotice(ms: number): string {
  if (ms === 0) return '0 (off)'
  return ms % 60_000 === 0 ? `${ms}ms (${ms / 60_000} min)` : `${ms}ms (${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)} s)`
}

/**
 * config.json 읽기
 */
export function loadSmonConfig(): SmonConfig {
  try {
    if (existsSync(CONFIG_FILE)) {
      const content = readFileSync(CONFIG_FILE, 'utf-8')
      return JSON.parse(content)
    }
  } catch {
    // ignore
  }
  return {}
}

/**
 * config.json 저장
 */
function saveSmonConfig(config: SmonConfig): void {
  const dir = join(homedir(), '.ist', 'smon')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2))
}

/**
 * Register config command
 */
export function registerConfigCommand(program: Command): void {
  const configCmd = program
    .command('config')
    .description('Manage smon configuration (~/.ist/smon/config.json)')

  configCmd
    .command('set')
    .description('Set a config value')
    .argument('<key>', 'Config key: strategy | server | approverCli | promptCapture.enabled | promptCapture.rawTail | escalationDetail | notifyOnly | selfWatch | longJudgmentNoticeMs | judgmentTimeoutMs | abandonedWaitingMs | selfWatchEscalateTo')
    .argument('<value>', 'Config value')
    .action((key: string, value: string) => {
      const config = loadSmonConfig()

      switch (key) {
        case 'strategy':
          if (!KNOWN_STRATEGIES.includes(value as any)) {
            console.error(`Error: strategy must be one of: ${KNOWN_STRATEGIES.join(', ')} (got "${value}")`)
            process.exit(1)
          }
          config.defaultStrategy = value
          break
        case 'server':
          config.defaultServer = value
          break
        case 'approverCli':
          // Reuse the same validation as watch.ts's --approver-cli.
          if (!KNOWN_APPROVER_CLIS.includes(value as any)) {
            console.error(`Error: approverCli must be one of: ${KNOWN_APPROVER_CLIS.join(', ')} (got "${value}")`)
            process.exit(1)
          }
          config.approverCli = value
          break
        case 'promptCapture.enabled':
        case 'promptCapture.rawTail': {
          if (value !== 'true' && value !== 'false') {
            console.error(`Error: ${key} must be true or false (got "${value}")`)
            process.exit(1)
          }
          const sub = key.split('.')[1] as 'enabled' | 'rawTail'
          config.promptCapture = { ...(config.promptCapture ?? {}), [sub]: value === 'true' }
          break
        }
        case 'notifyOnly': {
          if (value !== 'true' && value !== 'false') {
            console.error(`Error: notifyOnly must be true or false (got "${value}")`)
            process.exit(1)
          }
          config.notifyOnly = value === 'true'
          break
        }
        case 'selfWatch': {
          if (value !== 'true' && value !== 'false') {
            console.error(`Error: selfWatch must be true or false (got "${value}")`)
            process.exit(1)
          }
          config.selfWatch = value === 'true'
          break
        }
        case 'escalationDetail': {
          const mode = parseEscalationDetail(value)
          if (!mode) {
            console.error(`Error: escalationDetail must be one of: line, prompt, full, tail:N (got "${value}")`)
            process.exit(1)
          }
          config.escalationDetail = mode
          break
        }
        case 'longJudgmentNoticeMs': {
          const ms = parseLongJudgmentNoticeMs(value)
          if (ms === null) {
            console.error(`Error: longJudgmentNoticeMs must be a non-negative integer of milliseconds, 0 = off (got "${value}")`)
            process.exit(1)
          }
          config.longJudgmentNoticeMs = ms
          break
        }
        case 'selfWatchEscalateTo': {
          if (value === '') { delete config.selfWatchEscalateTo; break }
          if (!/^[\w.@:-]+$/.test(value)) {
            console.error(`Error: selfWatchEscalateTo must be a session name ([A-Za-z0-9_.@:-]), or "" to unset (got "${value}")`)
            process.exit(1)
          }
          config.selfWatchEscalateTo = value
          break
        }
        case 'judgmentTimeoutMs':
        case 'abandonedWaitingMs': {
          const ms = parseLongJudgmentNoticeMs(value)
          if (ms === null) {
            console.error(`Error: ${key} must be a non-negative integer of milliseconds, 0 = off (got "${value}")`)
            process.exit(1)
          }
          config[key] = ms
          break
        }
        default:
          console.error(`Error: unknown config key "${key}"`)
          console.error('Available keys: strategy, server, approverCli, promptCapture.enabled, promptCapture.rawTail, escalationDetail, notifyOnly, selfWatch, longJudgmentNoticeMs, judgmentTimeoutMs, abandonedWaitingMs, selfWatchEscalateTo')
          process.exit(1)
      }

      saveSmonConfig(config)
      console.log(`Set ${key} = ${value}`)
      if (key.startsWith('promptCapture.') || key === 'escalationDetail' || key === 'notifyOnly' || key === 'selfWatch' || key === 'longJudgmentNoticeMs' || key === 'selfWatchEscalateTo') {
        console.log('Note: running smon daemons read config at start — restart them (smon stop … && smon watch …) to apply.')
      }
    })

  configCmd
    .command('get')
    .description('Get a config value')
    .argument('<key>', 'Config key: strategy | server | approverCli | promptCapture.enabled | promptCapture.rawTail | escalationDetail | notifyOnly | selfWatch | longJudgmentNoticeMs | judgmentTimeoutMs | abandonedWaitingMs | selfWatchEscalateTo')
    .action((key: string) => {
      const config = loadSmonConfig()

      switch (key) {
        case 'strategy':
          console.log(config.defaultStrategy || 'deterministic (default)')
          break
        case 'server':
          console.log(config.defaultServer || '(not set, uses connection-config default)')
          break
        case 'approverCli':
          console.log(config.approverCli || '(not set, uses isesh default resolution)')
          break
        case 'promptCapture.enabled':
          console.log(config.promptCapture?.enabled !== undefined ? String(config.promptCapture.enabled) : 'true (default)')
          break
        case 'promptCapture.rawTail':
          console.log(config.promptCapture?.rawTail !== undefined ? String(config.promptCapture.rawTail) : 'false (default)')
          break
        case 'notifyOnly':
          console.log(config.notifyOnly === true ? 'true' : 'false (default)')
          break
        case 'selfWatch':
          console.log(config.selfWatch === true ? 'true' : config.selfWatch === false ? 'false' : 'false (default)')
          break
        case 'escalationDetail':
          console.log(config.escalationDetail || `${DEFAULT_ESCALATION_DETAIL} (default)`)
          break
        case 'longJudgmentNoticeMs':
          console.log(config.longJudgmentNoticeMs !== undefined ? String(config.longJudgmentNoticeMs) : `${DEFAULT_LONG_JUDGMENT_NOTICE_MS} (default)`)
          break
        case 'judgmentTimeoutMs':
        case 'abandonedWaitingMs':
          console.log(formatStuckMsValue(config, key))
          break
        case 'selfWatchEscalateTo':
          console.log(config.selfWatchEscalateTo || '(not set — the manager itself)')
          break
        default:
          console.error(`Error: unknown config key "${key}"`)
          console.error('Available keys: strategy, server, approverCli, promptCapture.enabled, promptCapture.rawTail, escalationDetail, notifyOnly, selfWatch, longJudgmentNoticeMs, judgmentTimeoutMs, abandonedWaitingMs, selfWatchEscalateTo')
          process.exit(1)
      }
    })

  configCmd
    .command('list')
    .description('List all config values')
    .action(() => {
      const config = loadSmonConfig()
      console.log('smon config (~/.ist/smon/config.json):')
      console.log(`  strategy   = ${config.defaultStrategy || 'deterministic (default)'}`)
      console.log(`  server     = ${config.defaultServer || '(not set, uses connection-config default)'}`)
      console.log(`  approverCli = ${config.approverCli || '(not set, uses isesh default resolution)'}`)
      console.log(`  promptCapture.enabled = ${config.promptCapture?.enabled !== undefined ? config.promptCapture.enabled : 'true (default)'}`)
      console.log(`  promptCapture.rawTail = ${config.promptCapture?.rawTail !== undefined ? config.promptCapture.rawTail : 'false (default)'}`)
      console.log(`  escalationDetail = ${config.escalationDetail || `${DEFAULT_ESCALATION_DETAIL} (default)`}`)
      console.log(`  notifyOnly = ${config.notifyOnly === true ? 'true' : 'false (default)'}`)
      console.log(`  selfWatch = ${config.selfWatch === true ? 'true' : config.selfWatch === false ? 'false' : 'false (default)'}`)
      console.log(`  longJudgmentNoticeMs = ${config.longJudgmentNoticeMs !== undefined ? config.longJudgmentNoticeMs : `${DEFAULT_LONG_JUDGMENT_NOTICE_MS} (default)`}`)
      console.log(`  judgmentTimeoutMs = ${formatStuckMsValue(config, 'judgmentTimeoutMs')}`)
      console.log(`  abandonedWaitingMs = ${formatStuckMsValue(config, 'abandonedWaitingMs')}`)
      console.log(`  selfWatchEscalateTo = ${config.selfWatchEscalateTo || '(not set — the manager itself)'}`)
      console.log('')
      console.log(`Valid keys: strategy (${KNOWN_STRATEGIES.join('|')}), server, approverCli (${KNOWN_APPROVER_CLIS.join('|')}), promptCapture.enabled|rawTail (true|false), escalationDetail (line|prompt|full|tail:N), notifyOnly (true|false), selfWatch (true|false), longJudgmentNoticeMs (ms, 0 = off), judgmentTimeoutMs / abandonedWaitingMs (ms, 0 = off; read by smon status --stuck), selfWatchEscalateTo (session; "" = unset)`)
      console.log('Tier B (AI auto-approval) is enabled via strategy=session; see `smon watch --strategy`.')
      console.log('Config is read when a daemon starts — restart running daemons after changing it (judgmentTimeoutMs / abandonedWaitingMs are read by every smon status --stuck).')
    })
}
