# tmux 사용 전수 조사: ITerminalBackend 매핑과 공백 (win-dev 과제 2)

> 조사만 했고 코드는 고치지 않았다. 기준일 2026-10-30, terminal-backend v0.3.0 (`b981751`).
> 원칙: tmux는 `@ist/terminal-backend`만 안다. messenger, sesh, sbot은 이 패키지만 쓰도록 옮길 예정이다.
> 목표 시나리오: Windows(ConPTY)에서 설치 → isesh로 worker 스폰 → imessenger로 지시하고 전달 확인 → sbot/smon으로 승인. interactive attach 렌더는 범위 밖이다.
> 비교 기준: `src/interface.ts`, `src/tmux/TmuxBackend.ts`, `src/conpty/ConPtyBackend.ts`, `experimental/conpty-supervisor/src/{Supervisor,ScreenBuffer,protocol}.ts`.

표기: ✅ = 기존 메서드로 대체됨 · ⚠️ = 대체되지만 옵션이나 동작이 다름 · ❌ = 공백 (인터페이스 확장 필요)

---

## 1. 사용처별 tmux 동작 → 매핑 표

### 1.1 messenger/packages/basic/src/tmux.ts (imessenger send의 핵심)

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 33 | `has-session -t =NAME` | `hasSession` (`prefix:'', quoteTarget:false, hasSessionRedirect:false`) | ✅ | a53c7ea에서 쓴 옵션과 같다 |
| 55–59, 84–85 | `load-buffer -b B tmp` → **`paste-buffer -p -b B -d -t =NAME:`** | `sendText` | ❌ **bracketed paste 없음** | TmuxBackend.sendText는 `-p` 없이 붙여 넣는다 (`TmuxBackend.ts` sendText). 이 `-p`는 a53c7ea 이후에 추가됐다. 없으면 Claude Code가 multiline 다음 Enter를 삼킨다 (send-retry experiments: `-p` 없이 100% STUCK) → §2.1 |
| 56 | load와 paste 사이 `sleep(50)` | (backend 내부) | ⚠️ | 바뀌는 것은 타이밍뿐이다. backend 안에 둘지 consumer에 둘지 결정 필요 |
| 65, 99 | `send-keys -t =NAME: Enter` | `sendKeys(t,'Enter',{asKeyName:true})` | ✅ | |
| 106 | `send-keys … Escape` | `sendKeys(t,'Escape',{asKeyName:true})` | ✅ | |
| 118 | `send-keys … <keyName>` (Up, C-c, y …) | `sendKeys(asKeyName)` | ⚠️ ConPTY 키 테이블 부족 | §2.3 |
| 163 | `capture-pane -t =NAME: -p` | `capture` | ✅ | |
| 172 | `list-sessions -F "#{session_name}"` | `listSessions` | ✅ | |
| 187 | `display-message -p "#S"` (`$TMUX` 가드) | `getCurrentSession` | ✅ | 동기→비동기로 바뀐다 (a53c7ea에서 `resolver.getCurrentSession`이 async가 됨) |

### 1.2 messenger/packages/send-retry/src/tmux.ts (전달 확인 / submit 판정)

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 21 | `has-session -t =NAME` | `hasSession` | ✅ | |
| 33–35 | `capture-pane -t =NAME: -p[ -e] [-S -N]` | `capture({lines, ansi})` → `.ansi`(raw) 사용 | ⚠️ | TmuxBackend는 같은 순서로 `-p -e -S -N`을 낸다 ✅. ConPTY는 `ansi`일 때 `renderAnsi()`가 `lines`를 무시하고 전체를 직렬화한다 (Supervisor.ts capture). consumer가 `stripStyled(raw)`를 쓰므로 범위가 tmux와 다르다 |
| 61–62 | load + `paste-buffer` (`-p` 없음) | `sendText` | ✅ | |
| 87–88 | load + **`paste-buffer -d -p`** | — | ❌ | §2.1과 같은 공백 |
| 109 | `display-message -p -t =NAME: '#{session_created}\t#{pane_current_command}'` | — | ❌ | `submit.ts:103` → `detectCli(pane, paneCommand)`가 CLI를 판정하는 데 쓴다. §2.4 |
| 123, 130 | `send-keys Enter/Escape` | `sendKeys(asKeyName)` | ✅ | |

### 1.3 messenger/packages/cli/src/keyCommand.ts (`imessenger key`, smon 승인 경로)

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 279 | `execFile tmux send-keys -t =S: <KeyName>` (Up/Down/Enter/BTab/F1–12/KP*/C-x/M-x/S-Up …) | `sendKeys(asKeyName)` | ⚠️ | 이름 자체는 consumer가 정규화한다. **ConPTY 매핑이 7개뿐** → §2.3 |
| 280 | `execFile tmux send-keys -t =S: -l -- <text>` (**literal**) | — | ❌ | `SendKeysOptions`에 literal 옵션이 없다. 그냥 `sendKeys`(따옴표 텍스트)를 쓰면 ① tmux가 `"Enter"`처럼 키 이름과 같은 텍스트를 키로 해석하고 ② TmuxBackend가 `exec` 셸 문자열을 쓰므로 `$()`, 백틱, `"`가 셸 해석된다 (**injection**). §2.2 |
| 281 | `execFile tmux capture-pane -t =S: -p` | `capture` | ✅ | |

### 1.4 smon/packages/sbot/src/tmux.ts + strategies/session.ts (sbot 승인자)

| 위치 | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| tmux.ts:36 | `which tmux` | `isAvailable` | ✅ | |
| tmux.ts:50 | `has-session -t "=ist--X" 2>/dev/null` | `hasSession` (기본 옵션) | ✅ | 기본 convention과 같은 문자열이다 |
| tmux.ts:62 | `list-sessions -F` | `listSessions` | ✅ | |
| tmux.ts:84, 108 | `capture-pane -t "=X:w.p" -p [-S -N]` | `capture({window,pane},{lines})` | ✅ | `lines:0` → `-S -0`, `opts.lines!==undefined` 그대로 ✅. ConPTY는 window/pane을 무시한다 (MVP 단일 pane) |
| tmux.ts:137–140, 158 | `send-keys -t "=X:w.p" "keys" [Enter]` | `sendKeys(t,keys,{enter})` | ✅ | |
| tmux.ts:177, 206 | `send-keys … Enter/Escape` | `sendKeys(asKeyName)` | ✅ | |
| tmux.ts:271 | `display -t … -p "#{pane_width} #{pane_height}"` | `getPaneSize` | ⚠️ | ConPTY는 이 backend 인스턴스가 만든 세션의 생성 시 크기만 안다. sbot이 다른 프로세스 세션을 조회하면 **null**이다. supervisor `list()` meta에 cols/rows가 있으니 그걸로 해소 가능 → §2.4 |
| tmux.ts:231 watchPane | capture 폴링 | `watch` | ⚠️ | §2.5 (backend마다 의미가 다르다) |
| session.ts:520 | `spawnSync tmux send-keys -t ist--A /clear Enter` | `sendKeys(t,'/clear',{enter:true})` | ✅ | 원래 **`=` 앵커가 없는** target이었다. 이전하면 `"=ist--A:"`로 엄격해진다 (개선) |
| session.ts:674 | `send-keys -t ist--A Enter` | `sendKeys(asKeyName)` | ✅ | 위와 같음 |
| session.ts:836–841 | `send-keys … Escape` ×2–3 | `sendKeys(asKeyName)` | ✅ | |
| session.ts:500 | `spawnSync isesh start … -d` | (tmux 아님) | — | isesh CLI에 위임하므로 backend 범위 밖이다 |

### 1.5 smon/packages/smon-approval/src/actions.ts

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 244 | `capture-pane -p **-J** -S -300 -t =ist--X:` | `capture({lines:300})` | ❌ `-J` 없음 | wrap된 줄을 이어 붙이는 옵션이다. Responder의 prompt 판정에 쓴다 → §2.6 |
| 350 | (imessenger ENOENT fallback) `send-keys -t "=ist--X:" Escape` | `sendKeys(asKeyName)` | ✅ | 아니면 이 fallback을 없애는 것도 방법이다 (imessenger가 필수 설치라면) |
| 그 외 | `imessenger key/send/cancel` | (imessenger CLI) | — | 간접 경로라 §1.1/1.3이 해소되면 같이 해소된다 |

### 1.6 sesh/packages/session/src/{session,logsession}.ts

| 위치 | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| session.ts:300–302 | (win32) backend.hasSession + renameSession(newLogFile) | ✅ 이미 backend 사용 | ✅ | |
| session.ts:316, 321 | (Linux) `has-session -t =OLD 2>/dev/null`, `rename-session -t =OLD NEW` | `hasSession` + `renameSession` | ✅ | **OS 분기가 남아 있다.** 기본 convention은 따옴표를 쓰고 `lifecycleAnchor:true`라 `"=ist--OLD"`가 된다. 바이트 동일이 필요하면 `{prefix:'', quoteTarget:false}`(lifecycleAnchor true). 그러면 `rename-session -t =OLD NEW`와 일치한다. 이것만 쓰면 분기를 제거할 수 있다 |
| logsession.ts:146 | loggable `tmuxSessionExists` (→ backend) | ✅ | ✅ | |
| logsession.ts:161 | `pickBackend(...).listSessions()` | ✅ | ✅ | |
| logsession.ts attach | `session.attach()` → attachInteractive | ✅ (범위 밖) | — | |

### 1.7 loggable-session/packages/core/src/LoggableSession.ts

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 134/141 | new-session | `createSession` | ✅ | |
| 142–143 | (Linux 직접 exec) `set-option -t N mouse on`, `history-limit 50000` | `setOption` (`quoteOptionValue:false`) | ✅ | backend를 거치지 않고 직접 호출한다. 이전만 하면 된다. ConPTY는 Unsupported라 win32에서는 skip이 맞다 (mouse/history는 ConPTY에서 의미가 없다) |
| 145, 441–462 | (Linux 직접 exec) `set-environment -t N KEY "v"` (IST_CLI_TYPE, CHOOK_*, PATH) | `setEnvironment` (`lifecycleAnchor:false`) | ✅ | 바이트 동일하다. ConPTY는 이미 create-time env(`collectSessionEnv`)로 우회하고 있다 |
| 165 | `which tmux` | `isAvailable` | ✅ | |
| 263/351 | terminal-display(rename-window/status) | `renameWindow`/`setOption` | ✅ | win32는 tmuxSession을 undefined로 넘겨 skip한다 |
| 414/647 | attach | `attachInteractive` | ✅ (범위 밖) | |
| 489 | `@ist/cli-startup.processStartupPrompts` (tmux 직접 호출, win32 skip) | capture + sendKeys로 이전 가능 | ⚠️ **범위 밖 패키지** | codex trust/update 프롬프트를 처리한다. win32 worker가 codex면 시나리오가 막힌다. 별도 과제가 필요하다 |
| 603 | kill-session | `killSession` | ✅ | |
| 857 | (Linux 직접 exec) `rename-session -t OLD NEW` | `renameSession` | ✅ | win32는 이미 backend를 쓴다. Linux 분기만 정리하면 된다 |

### 1.8 loggable-session/…/processors/PipePaneProcessor.ts

| L | tmux 동작 | 매핑 | 상태 | 비고 |
|---|---|---|---|---|
| 61, 168, 208 | `pipe-pane -t S ''` (끄기) | — | ❌ | §2.5 |
| 67 | `pipe-pane -t S 'cat >> /tmp/ist-pipe-raw-S'` (raw 바이트 tee, **tmux 서버가 소유**) | — | ❌ (win32는 `CreateSessionOptions.logFile`로 이미 해결) | |
| 151 | `capture-pane -t S -p -S -2000` (초기 화면 seed) | `capture({lines:2000})` | ✅ | |

---

## 2. 공백 상세와 제안

### 2.1 bracketed paste (`paste-buffer -p`): ❌, 우선순위 최상

- **현황**: TmuxBackend.sendText는 `paste-buffer -b B -d -t T`만 내고 `-p`가 없다. ConPtyBackend.sendText는 `\n→\r`로 정규화한 뒤 supervisor `pty.write(text)`로 raw write한다. bracket 마커는 없다.
- **영향**:
  - Linux: messenger/basic(현행)과 send-retry `pasteTextBracketed`의 동작을 재현할 수 없다. 이전하면 multiline 전송이 회귀한다 (Enter가 삼켜진다).
  - **Windows가 더 심각하다**: 지금 `\r` 정규화는 줄마다 *submit*되는 구조다. 4줄짜리 지시가 Claude Code에 개별 메시지 4개로 들어갈 수 있다. tmux `-p`는 한 덩어리 paste다. imessenger로 지시하는 시나리오에 직접 걸린다.
- **ConPTY 구현 가능성: 구현 가능 (Windows 실측 필요)**
  - supervisor ScreenBuffer는 `@xterm/headless`다. 출력 스트림의 `DECSET ?2004`를 추적하는 `term.modes.bracketedPasteMode`가 있으므로 tmux와 같은 조건부 bracketing(앱이 2004를 켰을 때만)을 재현할 수 있다.
  - 쓰기: `ESC[200~` + body + `ESC[201~`. body 개행 처리(tmux는 `-r`이 없으면 LF→CR)는 tmux와 맞춰 CR로 바꾼다.
  - **위험**: conhost(ConPTY) 입력 파서가 `ESC[200~`를 앱(node raw mode, VT input)으로 그대로 넘기는지는 Windows 빌드에 따라 다르다. win-dev 실측 1회가 필요하다. 안 넘어가면 대안은 ① 본문 개행을 `ESC\r`(Claude Code의 줄바꿈 입력)나 Shift+Enter로 보내는 CLI별 전략, 또는 ② Unsupported 신호다.
- **제안 시그니처** (additive):
  ```ts
  export interface SendTextOptions {
    /** tmux `paste-buffer -p`. 앱이 bracketed-paste mode(DECSET 2004)를 켰을 때만 마커로 감싼다. */
    bracketed?: boolean
  }
  sendText(t: SessionTarget, text: string, opts?: SendTextOptions): Promise<void>
  ```
  - Tmux: `paste-buffer -p -b "B" -d -t T`. basic은 `-p -b … -d`, send-retry는 `-b … -d -p` 순서다. 바이트 동일까지 맞추려면 flag 순서 옵션(`pasteFlagOrder`)이나 golden 재승인이 필요하다.
  - ConPTY: supervisor wire `sendText{bracketed}` 추가. 비활성 mode면 plain write다.
  - 지원 불가 판정이 나면 `bracketed:true`일 때 `TerminalFeatureUnsupportedError('paste-bracketed')`. 현재 `supportsFeature('paste-buffer')`가 ConPTY에서 false인데 sendText는 구현돼 있어 신호가 서로 맞지 않는다. `'paste-bracketed'` feature를 따로 두기를 권장한다.

### 2.2 literal 입력 (`send-keys -l --`)과 셸 이스케이프: ❌, 우선순위 높음

- **현황**: `SendKeysOptions`는 `{enter, asKeyName}`뿐이다. 텍스트는 `"keys"` 따옴표로 셸 문자열에 들어간다 (`exec`). keyCommand는 `execFile` argv라 셸을 거치지 않는다.
- **문제**: ① `-l`이 없으면 tmux가 텍스트 토큰을 키 이름으로 해석할 수 있다 (예: `y` 단일 문자는 괜찮지만 `Enter`, `Space`라는 텍스트는 키가 된다). ② `"`, `$`, `` ` ``, `\`가 들어간 텍스트는 셸 injection이 된다. imessenger key는 사용자나 에이전트 텍스트를 받는다.
- **ConPTY**: 키 이름이 아닌 send는 이미 raw write라 literal이다. **구현 비용 0.**
- **제안**:
  ```ts
  interface SendKeysOptions { enter?: boolean; asKeyName?: boolean; /** tmux `send-keys -l --` (key-name 해석 금지) */ literal?: boolean }
  ```
  - Tmux: `literal` → `send-keys -t T -l -- <text>`. **argv 실행이 필수**다. `CommandExecutor`에 `runArgv?(file, args, opts)`를 additive로 추가하고, literal 경로만 argv를 쓴다 (기존 golden 문자열은 그대로 유지). golden 테스트용으로 argv를 조인한 문자열을 assert하는 seam도 둔다.

### 2.3 ConPTY 키 이름 테이블: ⚠️ (인터페이스는 OK, 구현 공백)

- **현황**: `Supervisor.keyNameToBytes`는 Enter, Escape, Tab, Space, BSpace, C-c, C-d **7개만** 처리하고, **모르는 토큰은 literal 텍스트로 그대로 넘긴다**. 그래서 `imessenger key S Down Enter`가 Windows에서는 "Down"이라는 글자를 입력한 뒤 Enter를 누른다. 승인 다이얼로그에서 오선택할 수 있고 위험하다. "silent no-op/오동작 금지" 원칙에도 어긋난다.
- **필요 집합** (keyCommand `NAMED_KEYS` 및 smon-approval `TMUX_KEY_NAME` 기준): Up/Down/Left/Right(`ESC[A..D`), Home/End, PageUp/PageDown/PPage/NPage/PgUp/PgDn, Insert/IC, Delete/DC, BTab(`ESC[Z`), F1–F12, KPEnter/KP0–9, `C-<x>`(0x01–0x1a 등), `M-<x>`(ESC 접두), `S-<arrow>`(`ESC[1;2A`), `C-<arrow>`(`;5`). Up/Down은 앱의 DECCKM(application cursor) 모드에 따라 `ESCOA`/`ESC[A`가 갈린다. xterm-headless `modes.applicationCursorKeysMode`로 판정할 수 있다.
- **구현 가능**: supervisor에서만 고치면 되고 인터페이스는 바꾸지 않는다. 모르는 키 이름은 **throw**하는 것으로 바꿀 것 (`TerminalFeatureUnsupportedError('key:<name>')`).

### 2.4 형식 조회 (`display-message -p '#{…}'`): ❌, 일부

| 용도 | 사용처 | 현재 매핑 | 제안 |
|---|---|---|---|
| `#S` 현재 세션 | basic:187, events/writer.ts:167, sesh-core identity.ts:14, smon-cli reconnect/stop/callerGuard | `getCurrentSession` ✅ | 이전만 하면 된다 |
| `#{pane_width} #{pane_height}` | sbot:271 | `getPaneSize` ⚠️ | ConPTY: 인스턴스 로컬 `sizes` 대신 supervisor `list()` meta의 cols/rows를 쓴다 (프로세스 간에도 정확) |
| `#{pane_id}` | hook-utils | `getPaneId` (ConPTY Unsupported) | 그대로 둔다 |
| `#{session_created}` | send-retry:109 | ❌ | 아래 `getSessionInfo` |
| `#{pane_current_command}` | send-retry:109 → `detectCli` | ❌ | 아래 `getSessionInfo` |
| `#{pane_pid}` | smon-core monitor.ts:2135, smon-cli patternProvider/promptCaptureWiring (범위 밖이지만 smon 승인 시나리오에 걸림) | ❌ (`listSessions().pid`로 우회 가능) | 아래 `getSessionInfo` |

**제안**: 자유 형식 `display-message(format)` 패스스루는 넣지 않는다. tmux 포맷 언어가 새어 나오기 때문이다. 대신 typed 조회를 하나 둔다.
```ts
interface SessionDetails extends SessionInfo {
  createdAt?: string          // tmux #{session_created} | supervisor meta.createdAt
  pid?: number                // tmux #{pane_pid}        | supervisor meta.pid (pty root)
  width?: number; height?: number
  /** foreground 명령의 basename. tmux #{pane_current_command}. 알 수 없으면 undefined */
  currentCommand?: string
}
getSessionInfo?(t: SessionTarget): Promise<SessionDetails | null>
```
- Tmux: `display-message -p -t T '#{session_created}\t#{pane_pid}\t#{pane_current_command}\t#{pane_width} #{pane_height}'` 한 번으로 조회한다.
- ConPTY: createdAt, pid, cols/rows는 supervisor meta에 이미 있다 (`list()`가 meta 전체를 반환하므로 wire는 바꾸지 않아도 된다. ConPtyBackend 매핑만 넓히면 된다). `currentCommand`: Windows에는 tty foreground process group 개념이 없다. **근사치는 구현 가능**하다: pty root의 프로세스 트리에서 가장 깊은 비-shell 자식 (`cmd.exe /c claude.cmd` → node → …). 비용과 정확도가 낮으니 MVP에서는 **root 실행 파일 basename**(`create` 시 command)만 반환하고, 모르면 undefined다. send-retry `detectCli`는 이미 화면 기반으로 fallback하므로(`paneCommand ?? ''`) undefined를 허용한다.

### 2.5 pipe-pane 로깅과 `watch`/`logFile`: ⚠️, 설계 정리 필요

- **watch로는 대체할 수 없다**:
  - TmuxBackend.watch는 **capture 폴링이고 화면 diff 전체를 전달**한다 (sbot watchPane 재현). ConPtyBackend.watch는 **raw pty 바이트 스트림**(onData)이다. 이름은 같은데 의미가 다르다. PipePaneProcessor는 raw 바이트를 TerminalEmulator에 넣으므로 tmux 쪽 watch로는 대체할 수 없다.
  - pipe-pane은 **tmux 서버가 소유하는 tee**라 클라이언트 프로세스가 죽어도 유지된다. watch는 호출한 프로세스의 수명에 묶인다 (PipePane이 detached node 자식을 두는 이유와 같다).
  - ConPTY daemon 모드의 `watch.stop()`은 unsubscribe를 하지 않는다 (`return () => {}`, "MVP"). 구독이 누수된다.
- **win32는 이미 해결돼 있다**: `CreateSessionOptions.logFile`에 supervisor host가 서버 측 tee를 둔다 (rename 시 `newLogFile` retarget, ProcessorFactory win32 → Noop). 시나리오 기준으로는 공백이 아니다.
- **남은 비대칭**: logFile은 **렌더된 .txt**를 쓰고, pipe-pane은 **raw** 파일을 쓴 뒤 consumer가 렌더한다. Linux에서 PipePaneProcessor를 backend 뒤로 옮기려면 둘 중 하나를 고른다:
  - (A, 권장) **TmuxBackend가 `logFile`을 직접 구현한다**: createSession 직후 `pipe-pane -o -t T 'cat >> <raw>'`를 걸고, 렌더 .txt는 consumer 몫으로 둔다. 그러면 `logFile` 의미가 "raw transcript"와 "rendered"로 갈린다. 그래서 별도 메서드로 분리하는 편이 깔끔하다:
    ```ts
    /** 서버 소유 출력 tee 시작/중지 (tmux pipe-pane / supervisor host tee). 클라이언트 수명과 무관 */
    startOutputLog?(t: SessionTarget, file: string, opts?: { format: 'raw' | 'rendered' }): Promise<void>
    stopOutputLog?(t: SessionTarget): Promise<void>
    ```
    Tmux는 `raw`만 지원한다 (`rendered` → Unsupported). ConPTY는 `rendered`를 지원하고(현 host tee), `raw`도 이미 쓰고 있다. `logFile`을 주면 `.raw` companion(전체 raw append, PipePane RAW_FILE 대응)이 함께 생성된다 (Supervisor.ts F2, `Supervisor.raw-log.test.ts`). 단독 raw 경로를 지정하는 API는 없다. 양쪽 모두 구현할 수 있다.
  - (B) Linux PipePaneProcessor는 loggable 내부에 tmux 예외로 남겨 둔다. "tmux는 backend만 안다" 원칙 위반이므로 비권장.
- 덧붙여 `watch` 계약에 `mode: 'screen' | 'raw'`를 명시하기를 권장한다 (Tmux raw = Unsupported 또는 pipe-pane FIFO 구현).

### 2.6 capture `-J` (wrap된 줄 이어 붙이기): ❌

- 사용처: smon-approval actions.ts:244 (Responder 화면 판정).
- 제안: `CaptureOptions.joinWrapped?: boolean`. Tmux는 `-J`를 붙인다. ConPTY는 xterm buffer line의 `isWrapped` 플래그로 이어 붙인다 (`renderPlain*`에 분기 추가). **구현 가능.**
- 함께 고칠 것: ConPTY `capture({ansi, lines})`의 ansi가 `lines`를 무시한다 (§1.2). 또 ConPTY는 끝의 빈 줄을 trim하고 tmux는 trim하지 않아서 `lineCount`가 서로 다르다. parity 테스트로 고정해야 한다.

### 2.7 show-environment: 대상 파일에서는 미사용 (주변 사용처 참고)

- 대상 10개 파일에서는 **사용하지 않는다.**
- 주변 사용처:
  - `ist-detector/agent/multi-agent.ts:1475`: `show-environment -t S IST_CLI_TYPE` (세션별 CLI 판정)
  - `sesh/xenv/tmux.ts:79`: `show-environment -g` (tmux **서버 전역** env, xenv seed/unseed)
  - tda e2e harness
- 제안: `getEnvironment?(t, key): Promise<string | undefined>`. Tmux는 `show-environment -t T KEY`. ConPTY는 supervisor가 create-time env를 meta에 보관하면 구현 가능하다 (현재 meta에는 env가 없으니 wire 확장 필요). 단, ConPTY에서 live set-env는 불가하므로 create-time 값과 같다.
- `-g`(서버 전역)는 ConPTY에 대응 개념이 없다 → `TerminalFeatureUnsupportedError('global-environment')`. xenv는 tmux 서버 global env 오염을 다루는 도구라 Windows에서는 필요 없다. sesh-mgr 판단 사항이다.

### 2.8 switch-client: 대상 파일에서는 미사용

- 대상 10개 파일에서는 **사용하지 않는다.** 유일한 사용처는 `ist-ui/packages/tui/src/attach.ts:52` (`$TMUX` 안에서 `switch-client -t ist--X`)다. interactive attach UX라 **범위 밖**이다.
- 나중에 필요해지면 `attachInteractive(t, { switchIfInside?: boolean })`로 흡수한다. ConPTY는 "내부 클라이언트 전환" 개념이 없으므로 Unsupported다.

---

## 3. 9/13 이전 시도(a53c7ea, `feat/declaude-provider-wiring`)와의 차이

a53c7ea(basic T3.1a)가 쓴 매핑: `pickBackend({tmux:{prefix:'', exactMatch:true, quoteTarget:false, hasSessionRedirect:false}, conpty:{prefix:''}})`

- has/capture/list/Enter/Escape/sendKey → 위 §1.1의 ✅와 같다. 이 부분은 지금도 유효하다.
- `_sendKeys` = `sendText` → `sleep(postPasteDelay)` → `sendKeys('Enter',asKeyName)`. load와 paste 사이의 `sleep(50)`은 빠졌다.
- `getCurrentSession`은 async로 바뀌었다 (resolver 동반 수정).
- **당시에는 basic에 `-p`가 없었다.** 지금 basic은 `paste-buffer -p`를 쓰므로, a53c7ea를 그대로 다시 적용하면 bracketed paste가 회귀한다. §2.1을 먼저 해결해야 다시 적용할 수 있다.

## 4. 시나리오 기준 우선순위 (Windows: 스폰 → 지시 → 전달 확인 → 승인)

| 순위 | 공백 | 막히는 단계 | 작업 위치 |
|---|---|---|---|
| P0 | §2.3 ConPTY 키 테이블 (모르는 키를 literal로 통과시킴) | sbot/smon **승인** (Up/Down/BTab 선택) | conpty-supervisor (인터페이스 변경 없음) |
| P0 | §2.1 bracketed paste (`sendText{bracketed}`) | imessenger **지시** (multiline이 줄마다 submit됨) | interface + Tmux + supervisor wire (+Windows 실측) |
| P1 | §2.2 literal send (`sendKeys{literal}`) + argv 실행 | `imessenger key` 텍스트 토큰 | interface + Tmux(`runArgv`) |
| P1 | §2.4 `getSessionInfo` (createdAt/pid/size/currentCommand) | send-retry **전달 확인**의 CLI 판정, smon pid | interface + 양 backend (ConPTY는 meta 매핑만) |
| P1 | §2.6 capture `joinWrapped` + ansi/lines parity | smon-approval Responder 판정 | interface + 양 backend |
| P2 | §2.5 `startOutputLog/stopOutputLog`, `watch` 의미 명시, daemon unsubscribe | 시나리오는 이미 `logFile`로 해결. Linux 원칙 정합용 | interface + 양 backend |
| P2 | §2.7 `getEnvironment` | detector(범위 밖) | 선택 |
| — | `@ist/cli-startup` tmux 직접 호출 (codex 시작 프롬프트) | win32 codex worker 스폰 | 범위 밖 패키지. 별도 과제 |
| — | switch-client, show-environment -g | 범위 밖 / Windows에서 불필요 | — |

consumer 쪽 정리 (인터페이스 변경 없이 바로 이전할 수 있는 것): loggable의 Linux 직접 exec(`set-option`×2, `set-environment`×5, `rename-session`), sesh `renameTmuxSession`의 Linux 분기, sbot tmux.ts 전체, smon-approval Escape fallback, keyCommand의 pressKey/capture. 모두 기존 메서드와 convention 옵션으로 바이트 동일하게 옮길 수 있다 (sbot session.ts의 앵커 없는 target만 `=`가 붙는 쪽으로 의도적 변경).
