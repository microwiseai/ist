/**
 * callerGuard - 규칙 변경(쓰기) 명령의 호출자 판정 (fail-closed)
 *
 * 배경: 워커가 `smon allow add .*` 같은 명령으로 자기 요청을 스스로 허용하는 것을 막는다.
 *
 * isesh 메타데이터 실제 스키마:
 *   - ~/.ist/sessions/<name>.json        → { tmux_session: "ist--<name>", profile: "tda-worker" | "tda-worker-bypass" | "qa-code" | "tda-manager" | ..., ... }
 *   - ~/.ist/state/sessions/<name>.json  → 워커/서브매니저는 { manager: "<parent-session>" }
 *
 * 세션 이름 해석 순서: IST_SESSION env → tmux 세션명($TMUX 있을 때, 'ist--' 제거) → 프로세스 조상 ↔ tmux pane_pid 매칭.
 *
 * 판정 (우선순위 순):
 *   1. 프로필이 tda-worker 계열 / qa-* 계열          → 거부
 *   2. 프로필이 tda-manager 계열 (매니저 확정)        → 허용
 *   3. isesh state 에 manager 키 존재                 → 거부
 *   4. ist 관리 세션 안(IST_SESSION, ist-- tmux, ~/.ist/sessions 등록,
 *      또는 $TMUX 있는데 세션명 확인 불가)            → 거부 (fail-closed)
 *   5. 그 외 (ist 세션 밖 = 오너 터미널)               → 허용
 */

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { execSync } from 'child_process'

export type SessionSource = 'env' | 'tmux' | 'ancestry'

export interface CallerInfo {
  /** 해석된 ist 세션 이름 */
  sessionName?: string
  /** 세션 이름을 얻은 경로 */
  source?: SessionSource
  /** $TMUX 존재 여부 */
  inTmux?: boolean
  /** 확인된 tmux 세션 이름 (접두어 포함 원본) */
  tmuxSession?: string
  /** ~/.ist/sessions/<name>.json 존재 여부 */
  registered?: boolean
  /** ~/.ist/sessions/<name>.json 의 profile */
  profile?: string
  /** ~/.ist/state/sessions/<name>.json 의 manager 값 */
  manager?: unknown
}

export interface CallerVerdict {
  allow: boolean
  reason: string
  /** 판정에 쓰인 신호 목록 */
  signals: string[]
}

const WORKER_PROFILE_RE = /^(tda-worker($|[-_])|qa-)/i
const MANAGER_PROFILE_RE = /^tda-manager($|[-_])/i

function describeSignals(info: CallerInfo): string[] {
  const s: string[] = []
  if (info.sessionName) s.push(`session=${info.sessionName} (via ${info.source ?? '?'})`)
  s.push(`TMUX=${info.inTmux ? 'set' : 'unset'}`)
  if (info.tmuxSession) s.push(`tmux_session=${info.tmuxSession}`)
  if (info.sessionName) s.push(`registered=${info.registered ? 'yes' : 'no'}`)
  if (info.profile !== undefined) s.push(`profile=${info.profile}`)
  if (info.manager !== undefined) s.push(`state.manager=${String(info.manager)}`)
  return s
}

/**
 * 순수 판정 함수. I/O 없음.
 */
export function classifyCaller(info: CallerInfo): CallerVerdict {
  const signals = describeSignals(info)
  const profile = typeof info.profile === 'string' ? info.profile.trim() : undefined
  const hasManagerKey = typeof info.manager === 'string' && info.manager.trim() !== ''

  if (profile && WORKER_PROFILE_RE.test(profile)) {
    return { allow: false, reason: `worker profile '${profile}'`, signals }
  }
  if (profile && MANAGER_PROFILE_RE.test(profile)) {
    return { allow: true, reason: `manager profile '${profile}'`, signals }
  }
  if (hasManagerKey) {
    return { allow: false, reason: `isesh state has manager '${String(info.manager)}' (role not confirmed as manager)`, signals }
  }

  const inIst =
    info.source === 'env' ||
    !!info.registered ||
    (!!info.tmuxSession && info.tmuxSession.startsWith('ist--')) ||
    !!info.sessionName
  if (inIst) {
    return { allow: false, reason: 'inside an ist-managed session but role is not confirmed as manager (fail-closed)', signals }
  }
  if (info.inTmux && !info.tmuxSession) {
    return { allow: false, reason: 'inside tmux but session name could not be determined (fail-closed)', signals }
  }
  return { allow: true, reason: 'outside ist-managed sessions (owner terminal)', signals }
}

// ─── I/O layer ──────────────────────────────────────────────

const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/

export interface ResolveDeps {
  env: NodeJS.ProcessEnv
  /** tmux 현재 세션명 (실패 시 undefined) */
  tmuxCurrentSession: () => string | undefined
  /** 모든 pane 의 pid → 세션명 */
  tmuxPanePids: () => Map<number, string>
  /** 자기 자신부터 init 까지의 조상 pid 목록 */
  ancestorPids: () => number[]
}

function sh(cmd: string): string | undefined {
  try {
    return execSync(cmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 3000 }).trim()
  } catch {
    return undefined
  }
}

export function readAncestorPids(start: number = process.pid): number[] {
  const out: number[] = []
  let pid = start
  for (let i = 0; i < 64 && pid > 1; i++) {
    out.push(pid)
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
      // comm 필드에 공백/괄호가 있을 수 있으므로 마지막 ')' 뒤를 파싱
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ppid = Number(rest[1])
      if (!Number.isFinite(ppid) || ppid === pid) break
      pid = ppid
    } catch {
      const p = sh(`ps -o ppid= -p ${pid}`)
      const ppid = p ? Number(p) : NaN
      if (!Number.isFinite(ppid) || ppid <= 0) break
      pid = ppid
    }
  }
  return out
}

export const defaultResolveDeps: ResolveDeps = {
  env: process.env,
  tmuxCurrentSession: () => sh('tmux display-message -p "#S"') || undefined,
  tmuxPanePids: () => {
    const m = new Map<number, string>()
    const raw = sh(`tmux list-panes -a -F '#{pane_pid} #S'`)
    for (const line of raw?.split('\n') ?? []) {
      const sp = line.indexOf(' ')
      if (sp > 0) m.set(Number(line.slice(0, sp)), line.slice(sp + 1))
    }
    return m
  },
  ancestorPids: () => readAncestorPids(),
}

/**
 * 세션 이름 해석: IST_SESSION → tmux(TMUX 있을 때) → 프로세스 조상 ↔ pane_pid.
 */
export function resolveSession(
  deps: ResolveDeps = defaultResolveDeps,
): Pick<CallerInfo, 'sessionName' | 'source' | 'inTmux' | 'tmuxSession'> {
  const inTmux = !!deps.env.TMUX
  const fromEnv = deps.env.IST_SESSION?.trim()
  if (fromEnv) return { sessionName: fromEnv, source: 'env', inTmux }

  if (inTmux) {
    const s = deps.tmuxCurrentSession()
    if (s) {
      return s.startsWith('ist--')
        ? { sessionName: s.slice(5), source: 'tmux', inTmux, tmuxSession: s }
        : { inTmux, tmuxSession: s }
    }
  }

  // env 가 지워졌거나 tmux 조회 실패: 조상 pid 가 어떤 pane 의 pid 인지 확인
  const panes = deps.tmuxPanePids()
  if (panes.size > 0) {
    for (const pid of deps.ancestorPids()) {
      const s = panes.get(pid)
      if (s) {
        return s.startsWith('ist--')
          ? { sessionName: s.slice(5), source: 'ancestry', inTmux, tmuxSession: s }
          : { inTmux, tmuxSession: s }
      }
    }
  }
  return { inTmux }
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined
    const data = JSON.parse(readFileSync(path, 'utf-8'))
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * 세션 메타데이터 수집 (읽기 전용).
 */
export function gatherCallerInfo(
  deps: ResolveDeps = defaultResolveDeps,
  home: string = homedir(),
): CallerInfo {
  const base: CallerInfo = resolveSession(deps)
  const name = base.sessionName
  if (!name || !SAFE_NAME_RE.test(name)) return base
  const metaPath = join(home, '.ist', 'sessions', `${name}.json`)
  const meta = readJson(metaPath)
  const state = readJson(join(home, '.ist', 'state', 'sessions', `${name}.json`))
  return {
    ...base,
    registered: existsSync(metaPath),
    profile: typeof meta?.profile === 'string' ? meta.profile : undefined,
    manager: state?.manager,
  }
}

/**
 * 쓰기 명령 가드: 허용되지 않으면 판정 근거 출력 후 exit 1.
 */
export function assertCallerMayModifyRules(action: string): void {
  const verdict = classifyCaller(gatherCallerInfo())
  if (!verdict.allow) {
    console.error(`Error: '${action}' denied — ${verdict.reason}.`)
    console.error(`  signals: ${verdict.signals.join(', ')}`)
    console.error('  Rule changes are owner-only: run from a terminal outside ist sessions, or from a tda-manager session.')
    process.exit(1)
  }
}
