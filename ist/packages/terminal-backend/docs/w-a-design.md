# W-A 설계 초안: R-LAUNCH, supervisor 생애주기, G5 (ConPTY)

- Status: **초안** (2026-10-31, win-dev-backend). D1·D4·D5·D6은 결정됐다(§5). D2·D3은 매니저 답을 기다리는 중이다. A1(재접속)의 backend 쪽은 `3bd2585`에서 구현했다.
- 상위 문서: architecture `campaigns/win-integration/README.md` W-A,
  `campaigns/tmux-dip/interface-v1.md` §0 R-LAUNCH·G5, §1.1, §1.2, 결정 4·6.
- 기준 코드: terminal-backend `03b791c`(0.5.0-beta.0 준비), conpty-supervisor `60e5900`(0.4.0-beta.0 준비).
- 표기: **[실측]**은 winbox에서 확인해야 하는 가정이다. 아직 확인하지 않았다. **[결정]**은 오너나 담당 매니저가 정할 일이다.

---

## 0. 요약

| 항목 | 지금 | 이 초안의 제안 |
|---|---|---|
| R-LAUNCH | 실행 파일 해석은 이미 backend에 있다(`src/v1/conpty/resolveCommand.ts`) | 남은 구멍 3개를 막는다: PATH·cwd 기준이 어긋남, `.cmd` 인자의 cmd 메타문자 injection, `.ps1` 처리 (§1) |
| 기동 | 처음 연결에 실패한 소비자가 watchdog를 띄운다. 동시에 띄우는 경우를 막지 않는다 | watchdog를 하나만 띄운다(pipe 잠금). 경합에서 진 router는 재시작하지 않는다 (§2.1) |
| hello | protocol과 기능 목록만 보낸다 | `version`, `pid`, `startedAt`을 더하고, 세션별(host) 기능 차이를 다룬다 (§2.2) |
| 재접속 | **끊기면 감지하지 못한다.** 요청은 timeout이 날 때까지 기다리고, wire는 `dispose()` 전까지 다시 만들지 않는다 | 끊김을 감지한다. 진행 중이던 요청은 `ServerUnavailable`로 끝내고, 다음 호출 때 다시 연결해 hello를 다시 받는다 (§2.3) |
| 종료 | router `shutdown`은 제어부만 닫는다. watchdog가 곧바로 다시 띄운다. 전체를 끄는 경로가 없다 | 범위를 정해 끄는 `shutdown {scope}`, 할 일이 없으면 스스로 종료, "다시 띄우지 말 것"을 뜻하는 종료 코드 (§2.4) |
| 고아 | 프로그램이 끝난 세션의 host가 **계속 살아 있다**(`has`=true). 레지스트리에 없는 host는 찾지 못한다 | pty가 끝나면 host도 종료한다(tmux와 같게). 부팅할 때 `ist-sess-*` pipe를 훑어 고아를 정리한다 (§2.5) |
| G5 | `identifyProcess`는 항상 null을 준다(fail-closed) | supervisor `identify` op. 조상 사슬과 생성 시각을 확인하고, 데이터 출처는 단계적으로 바꾼다 (§3) |

---

## 1. R-LAUNCH: 남은 일

이미 된 것은 interface-v1 §1.1의 규칙 그대로다: `where.exe` 결과 중 `.exe` > `.cmd`/`.bat` > `.ps1` > 첫 결과 순으로 고르고, `.cmd`/`.bat`는 `%ComSpec% /c`로 감싼다. `.ps1`만 있으면 `CommandFailed`를 낸다(결정 6). env는 클라이언트 env 위에 LaunchSpec.env를 얹고 마지막에 `IST_SESSION_NAME`을 넣는다(`ConPtyCore.ts:412-430`).

### 1.1 해석 기준이 실행 기준과 다르다

- `whereExe`는 **소비자 프로세스의** PATH와 cwd로 찾는다. 실제 spawn은 host가 `LaunchSpec.env`와 `LaunchSpec.cwd`로 한다.
  - LaunchSpec.env가 PATH를 바꾸면, 찾은 경로와 실제로 실행될 경로가 다를 수 있다.
  - `where.exe <name>`은 **현재 디렉터리부터** 찾는다. 소비자의 cwd에 `claude.exe`가 있으면 그게 고른 결과가 된다. 권한 경계 문제다(작업 트리에 놓인 실행 파일).
- 제안:
  - `where.exe "$PATH:<name>"` 형태로 PATH만 찾게 한다. 이 형태가 where.exe에서 동작하는지 **[실측]**.
  - 찾을 때 env의 PATH는 합친 env(client + spec.env)의 값을 쓴다(`execFile`의 `env`).
  - 해석 결과(`command`)는 디버그 로그에 남긴다.

### 1.2 `.cmd`/`.bat` 인자 injection (Windows판 R-INJ)

- `cmd /c x.cmd arg…`에서 cmd는 MSVCRT 인용 규칙을 따르지 않는다. 그래서 인자 안의 `& | < > ^ % !`, 줄바꿈, 짝이 맞지 않는 `"`가 **cmd 문법으로 해석된다**(BatBadBut, CVE-2024-27980과 같은 종류). node-pty는 인자를 MSVCRT 규칙으로 이어 붙이므로 막아 주지 않는다.
- 소비자 중 `claude`, `codex`는 npm shim(`.cmd`)인 경우가 많다. 그래서 이 경로가 기본 경로다.
- 선택지 (**D1 결정: (a) 거절**, §5):
  - (a) **거부(채택).** `.cmd`/`.bat`로 해석됐고 인자에 위 문자가 있으면 `InvalidOption`을 낸다. 가장 안전하다. 초기 프롬프트를 argv로 넘기는 사용처가 있으면 깨진다. 확인할 곳은 sesh-mgr(session-launch)다.
  - (b) 이스케이프. 전체를 `"`로 감싸고 `^`·`%%`로 이스케이프한다(Rust 표준 라이브러리 수정 방식). cmd 버전마다 규칙이 다르고 `%`는 완전히 막을 수 없다.
  - (c) 감싸지 않는다. shim이 가리키는 `node <script>`를 직접 찾아 `.exe`로 띄운다. npm shim 형식에 의존한다.
- 거부 규칙은 단위 시험으로 고정하고, 실제 cmd 동작은 **[실측]**한다. 오류 메시지에는 거절한 문자를 표시한다.
- **의존 (sesh-mgr 확인, 2026-10-31):** claude 어댑터는 system prompt를 argv에 넣는다. 그래서 거절 규칙을 적용하면 **대부분의 프로필에서 Windows `claude.cmd` 시작이 실패한다.** **오너 결정(D1 후속):** 거절은 유지한다. Windows E1 전에 다음 두 조건을 채운다.
  - ① claude 어댑터가 win32에서 파일 방식을 쓴다(system prompt를 argv가 아니라 파일로 넘긴다). **adapter-mgr 담당**, 요구는 전달됨.
  - ② backend: 같은 이름의 `.exe`가 있으면 `.cmd` shim보다 `.exe`를 먼저 쓴다(A5). `.exe`는 cmd를 거치지 않으므로 거절 규칙에 걸리지 않는다.
  - 실측 항목은 `docs/w1-winbox-probe.md` W1-L1이다(확정).
- **② 현황과 남은 일:**
  - 이미 된 것: `where.exe` 결과 **전체**에서 `.exe`를 먼저 고른다(`resolveCommand.ts`, 단위 시험 `prefers .exe > .cmd/.bat`). PATH 어딘가에 `claude.exe`가 있으면 `claude.cmd`보다 먼저 쓴다.
  - A5에서 된 것: (a) `argv[0]`이 `.cmd`/`.bat` **절대 경로**이고 같은 디렉터리에 같은 이름의 `.exe`가 있으면 그 `.exe`를 쓴다(`Win32ResolveDeps.exists`). (b) where 조회는 spawn과 같은 합친 env(client + spec.env)로 한다. 우선순위는 그대로다. D1 거절: `.cmd`/`.bat`로 해석됐고 argv[1..]에 `& | < > ^ % ! "`·CR·LF가 있으면 `InvalidOption`(keys `['argv']`, 메시지에 문자 표시)을 낸다. `"`는 짝이 맞아도 거절한다(node-pty의 `\"` 이스케이프를 cmd가 따르지 않아 인용 상태가 뒤집힌다). argv[0]은 검사하지 않는다.
  - 남은 것: `$PATH:` 형태와 where의 cwd 우선 검색은 [실측] 뒤 결정한다. (c) npm shim(`claude.cmd`)만 있고 `.exe`가 없을 때의 결과(거절)를 W1-L1에서 확인한다. 실측 전에 winbox의 claude 설치 형태(npm 전역 `.cmd`인지, native installer `claude.exe`인지)도 기록한다.

### 1.3 `.ps1`

- 결정 6(거부)을 유지한다. `.ps1`만 있는 사례가 실제로 나오면 그때 `powershell -NoProfile -File`을 검토한다. `-ExecutionPolicy Bypass`는 쓰지 않는다.

> **0.5.3 갱신 (win-dev 11/04 결정, loggable-core 0.9.0 규칙 D와 통일)**: 위 §1.1~1.3의 where.exe 규칙은 대체됐다. PATH를 직접 검색(PATHEXT·cwd 무관), PATH 순서가 우선, 같은 폴더면 `.exe` > `.cmd` > `.bat` > 확장자 없는 shim, 실행 가능한 것이 없을 때만 `.ps1` → `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <ps1>`(거절 대신). `.cmd`/`.bat`의 cmd 메타문자 거절(D1)과 절대경로 `.cmd`의 같은 폴더 `.exe` 우선(A5)은 유지. 구현 `src/v1/conpty/resolveCommand.ts`.

### 1.4 tmux 쪽

- 바꿀 것 없음. argv는 POSIX single-quote로 1회 escape하고(`TmuxCore`), 해석은 pane 셸에 맡긴다.

---

## 2. supervisor 생애주기

현재 구조(win32):

```
소비자(ConPtyCore) ──spawn detached──▶ watchdog-daemon ──spawn/respawn──▶ router-daemon
                                                                       │  control pipe \\.\pipe\ist-terminal-supervisor
                                                                       └─spawn detached──▶ host(daemon.js) × 세션
                                                                                          pipe \\.\pipe\ist-sess-<name>
레지스트리: %LOCALAPPDATA%\ist\supervisor\sessions.json (router가 소유)
```

### 2.1 기동

지금 동작은 이렇다: `ConPtyCore.connectDaemon`이 연결에 실패하면 watchdog를 detached로 띄우고 10초 동안 다시 연결해 본다.

문제:
1. 소비자 두 개가 동시에 처음 연결하면 **watchdog가 둘** 뜬다. 진 쪽 router는 pipe listen에 실패하고 `exit(1)`로 끝난다. 그런데 그 watchdog는 1초마다 router를 다시 띄우고, 이것이 끝없이 반복된다. Windows named pipe의 두 번째 listen이 `EADDRINUSE`로 실패하는지 **[실측]**. 실패하지 않고 인스턴스가 둘 생기면 문제가 더 크다. 연결이 두 router로 나뉘기 때문이다.
2. watchdog는 **소비자가 설치한 supervisor 사본**으로 뜬다(`createRequire(...).resolve`). 소비자마다 node_modules에 있는 사본의 버전이 다를 수 있고, 먼저 띄운 쪽의 버전이 이긴다.
3. daemon은 native node.exe에서 돌아야 한다(daemon.ts 주석). 지금은 소비자의 `process.execPath`를 쓴다. 설치 파일(portable Node)에서는 같은 node라 문제가 없지만, 다른 node로 실행된 소비자에서는 **[실측]**.

제안:
- **watchdog 하나만 띄우기.** watchdog가 시작할 때 잠금 pipe `\\.\pipe\ist-terminal-supervisor-wd[-<user>]`에 listen한다. 실패하면 이미 다른 watchdog가 있다는 뜻이므로 바로 종료한다. pipe는 프로세스가 죽으면 OS가 풀어 주므로 잠금 파일처럼 남는 일이 없다.
- **router의 종료 코드로 respawn을 정한다.** `listen EADDRINUSE` → 종료 코드 `75`("다른 router가 있다"), 정상 종료 → `0`. watchdog는 이 두 코드면 다시 띄우지 않고 자기도 종료한다. 연속으로 빨리 죽으면(예: 10초 안에 5회) 간격을 늘리고 로그를 남긴다.
- **pipe 이름에 사용자를 넣는다.** named pipe 이름은 기계 전체에서 공유된다. 여러 사용자(RDP)가 같은 이름을 쓰면 충돌하고, 서로의 데몬에 붙는다. 기본값을 `ist-terminal-supervisor-<username>`으로 하고, 호스트 pipe(`ist-sess-*`)와 POSIX `/tmp` 소켓도 같게 한다. 이것은 **protocol 변경이 아니고 기본 경로 변경**이다. 0.3·0.4 데몬과 섞여 있을 때의 이행 방법은 §2.6에 있다.
- 기동 대기 10초는 유지한다. 실패할 때 `ServerUnavailable` 메시지에 watchdog 로그 경로를 넣는다(`IST_SUPERVISOR_LOG`의 기본값을 정한다: `%LOCALAPPDATA%\ist\supervisor\logs\`).

### 2.2 hello

지금 응답: `{ protocol: 1, features: [...] }`. 0.4.0-beta.0으로 게시 예정이다.

제안 (protocol 2, 기존 필드는 그대로 두고 추가만 한다):

```ts
interface HelloWire {
  protocol: number
  features: string[]
  version?: string     // supervisor 패키지 버전 (진단과 이행 판단용)
  pid?: number         // router pid
  startedAt?: string   // router 기동 시각 (재기동 감지)
  role?: 'router' | 'host'
}
```

- **세션별 기능 차이.** 지금 router의 hello는 router 코드의 기능만 말한다. router를 새 버전으로 바꿔도 이전부터 살아 있던 host는 옛 코드다. 그러면 "router는 `sendText.bracketed`를 안다고 했는데 그 세션의 host는 무시하는" fail-open이 다시 생긴다(R-CAP). 그래서 다음과 같이 한다.
  - router는 reattach하거나 create할 때 host에 hello를 보내고, 레지스트리에 `hostFeatures`를 저장한다.
  - router는 세션 op를 보낼 때, 요청에 쓴 선택 필드가 그 host의 기능에 없으면 `CapabilityUnsupported`로 거부한다(router가 막는다).
  - backend는 capability를 지금처럼 router hello로 계산한다(세션과 무관한 기능). 세션별 거부는 typed error로 받는다. v1 시그니처는 바뀌지 않는다.

### 2.3 재접속

지금 동작(코드 확인함):
- `PipeClient`는 연결된 뒤 소켓의 `close`/`error`를 듣지 않는다(`pipe-client.ts:53`은 connect 전용). router가 죽으면 진행 중이던 요청은 응답을 받지 못하고, ConPtyCore의 op timeout이 날 때까지 기다린다.
- `ConPtyCore.wire`는 한 번 만들면 `dispose()` 전까지 바꾸지 않는다. 그래서 **router가 다시 떠도, 오래 사는 소비자(smon 데몬, messenger watch)는 프로세스를 다시 시작할 때까지 모든 호출이 timeout**으로 끝난다. watchdog와 reattach로 세션은 살아남지만, 소비자 쪽에서는 그 이점이 사라진다.

제안:
- supervisor `PipeClient`: 소켓에 `close`/`error`가 오면 진행 중인 요청과 구독을 모두 reject한다(`code: 'ServerUnavailable'`). 그리고 `onClose(cb)`를 연다.
- backend `ConPtyCore`:
  - wire가 닫히면 `wire`, `connecting`, `helloInfo`를 비운다. 다음 호출에서 다시 연결하고 hello를 다시 받는다. 자동 기동 규칙은 §2.1을 따른다.
  - 끊길 때 진행 중이던 호출은 `ServerUnavailable`로 실패한다. 다시 보내지 않는다. 입력은 멱등이 아니기 때문이다(붙여넣기가 두 번 들어갈 수 있다).
  - 다시 받은 hello의 기능이 **줄었으면** capability 결과가 바뀐다. 시작할 때 검증을 통과한 소비자가 나중에 기능을 잃는 경우다. v1 계약에 맞게 해당 호출에서 `CapabilityUnsupported`를 낸다. 시작할 때 한 번 하는 검증만 믿으면 안 된다는 점을 문서에 적는다.
  - `watch`는 끊기면 `onError`로 끝낸다(WatchOptions 계약: 오류 뒤 조용히 계속하지 않는다). 소비자가 다시 watch한다. 자동 재구독은 하지 않는다.
- 시험: Linux에서 router-daemon을 띄우고(이미 integration 시험이 있다) router를 죽였다 살린 뒤, 같은 ConPtyCore 인스턴스로 `hasSession`이 성공하는지 확인한다.

### 2.4 종료

지금 동작:
- router `shutdown` op → 제어부만 닫는다(host는 남는다). router 프로세스가 끝나면 watchdog가 1초 안에 다시 띄운다. 그래서 **프로토콜로 전체를 끌 방법이 없다**. watchdog를 직접 kill하는 수밖에 없다.
- host `shutdown` → host 종료.
- 세션 kill → router가 host에 `kill`과 `shutdown`을 보낸다. Windows는 `taskkill /T /F`로 프로세스 트리를 끝낸다.

제안:
- `shutdown { scope: 'control' | 'all' }`
  - `control`(기본, 지금 의미): router만 내린다. watchdog가 다시 띄운다. **이행(업그레이드)용이다.**
  - `all`: 모든 세션을 kill하고 host를 내린 뒤, router가 종료 코드 0으로 끝난다. watchdog도 종료한다. 제거(uninstall) 같은 경우에 쓴다. CLI는 **D4**(§5)에 따라 isesh의 별도 하위 명령으로 둔다.
- **할 일이 없으면 종료한다.** 세션이 0개인 상태가 N분(기본 30분, env로 조정) 계속되면 router는 종료 코드 0으로 끝나고 watchdog도 끝난다. 다음 소비자가 다시 띄운다. 사용하지 않는 기계에 프로세스가 남지 않게 하려는 것이다. **D3 결정됨**: 한다, N = 30분(`IST_SUPERVISOR_IDLE_MIN`, 0 = 끔). 진행 중인 create가 있으면 세지 않는다.
- backend v1 코어에는 생애주기 API를 더하지 않는다. backend는 ConPTY 확장 API `shutdownSupervisor({scope})`만 제공한다. CLI(확인 절차, tmux 안내)는 sesh-cli가 맡는다(D4). tmux에는 이 확장이 없다. `kill-server`로 대신하지 않는다.

### 2.5 고아 정리

고아가 생기는 경우와 대책:

| # | 경우 | 지금 | 대책 |
|---|---|---|---|
| O1 | 세션의 프로그램이 스스로 끝남(claude 종료) | host는 `exited=true`로 세션을 맵에 남긴다(`Supervisor.ts:193`, `has`=true). **host 프로세스가 계속 산다** | tmux 기본값(remain-on-exit off)과 같게 한다. pty가 끝나면 로그를 flush하고 `exit` push를 보낸 뒤 host가 스스로 종료한다(유예 2초). router는 `exit` push나 host 연결 끊김을 받으면 레지스트리에서 지운다. 끝난 뒤 화면을 읽어야 하는 사용처가 있는지는 **[결정]**(smon·e2e). 있다면 유예 시간 동안만 capture를 허용한다 |
| O2 | 레지스트리에 없는 host(레지스트리 쓰기 실패, 파일 삭제, 두 router 경합) | 보이지 않는다. list에 나오지 않고 kill도 할 수 없다 | router가 부팅할 때 `\\.\pipe\` 목록에서 `ist-sess-<user>-*`를 찾는다(`fs.readdirSync('\\\\.\\pipe\\')`, **[실측]**). 레지스트리에 없는 host는 hello와 `list`로 확인한다: 응답하면 다시 등록하고, 응답하지 않으면 로그만 남긴다(pid를 모르면 kill할 수 없다). POSIX는 `/tmp`의 sock 목록으로 같은 일을 한다 |
| O3 | 응답하지 않는 host(멈춤) | reattach할 때 ping에 실패하면 레지스트리에서만 지운다. 프로세스는 남는다 | 레지스트리에는 `hostPid`와 `createdAt`(create 시각)이 있다. host 프로세스의 생성 시각 필드를 더한다. 같은 pid가 아직 같은 프로세스이면(생성 시각이 맞으면, §3.2와 같은 방법) `taskkill /T /F`로 끝낸다. 다르면(pid 재사용) 건드리지 않는다 |
| O4 | watchdog 중복 | §2.1 문제 1 | §2.1 잠금 pipe |
| O5 | 로그아웃이나 재부팅 | 같은 로그온 세션의 detached 프로세스는 로그오프 때 함께 끝난다(**[실측]**). 다음 부팅의 reattach가 레지스트리를 정리한다 | 그대로 둔다. **재부팅 뒤 세션이 살아남는 것은 목표가 아니다.** tmux 서버도 재부팅하면 사라지므로 동등하다. 절전은 프로세스가 유지되므로 영향이 없다고 본다(**[실측]**) |

### 2.6 이행 (0.4 → 0.5 데몬)

- 새 backend가 hello를 받았는데 `version`이 없거나(≤0.4) protocol이 낮으면, 지금처럼 기능을 꺼서 fail-closed로 동작한다. 데몬을 자동으로 바꾸지는 않는다.
- 업그레이드 절차(설치 파일, 수동): `shutdown {scope:'control'}`을 보낸다 → 새 watchdog/router를 띄운다 → reattach한다. host는 옛 코드로 남고, §2.2의 세션별 기능으로 안전하게 다룬다. 옛 host는 세션이 끝날 때 함께 사라진다.
- pipe 이름에 사용자를 넣을 때(§2.1): 새 클라이언트는 새 이름에 먼저 연결해 본다. 실패하면 옛 이름에 hello를 보내고, 옛 데몬이 있으면 **새로 띄우지 않고 거기에 붙는다**(진단 로그를 남긴다). 그렇지 않으면 세션이 두 데몬에 나뉜다. 옛 이름을 언제까지 지원할지는 0.6에서 정한다.

---

## 3. G5: ConPTY `identifyProcess`

계약(interface-v1 §1.2, 이미 v1에 있다): `identifyProcess(pid = process.pid) → { session, via: 'process-tree' } | null`. env 마커는 믿지 않는다. 지금 ConPTY는 항상 null을 주고 `identity.processTree = false`다.

### 3.1 방식

- 세션의 루트 pid는 host가 안다(node-pty `pty.pid`. `.cmd`로 감싼 경우에는 `cmd.exe`의 pid다).
- 판정: 주어진 pid부터 부모 pid를 따라 올라가다가 어떤 세션의 루트 pid를 만나면 그 세션이다. 루트까지 가도 없으면 null이다.
- **어디서 계산하나: router.** router는 모든 세션의 루트 pid를 알고 있다(레지스트리 항목 `meta.pid`에 이미 있다). 새 op `identify { pid } → { name } | null`, 기능 이름 `identify.processTree`. backend는 이 기능이 있을 때만 `identity.processTree = true`로 둔다.

### 3.2 Windows에서 조심할 점

- **부모 pid는 다시 쓰일 수 있다.** Windows는 부모가 죽어도 자식의 부모를 바꾸지 않는다. 그래서 자식이 가진 부모 pid가 이미 다른 프로세스에 재사용됐을 수 있다. 사슬을 올라갈 때마다 **부모의 생성 시각이 자식의 생성 시각보다 앞서는지** 확인한다. 아니면 거기서 끊는다(null 쪽으로 판정한다). 세션 루트도 pid와 생성 시각을 함께 맞춘다.
- **위협 모델.** 같은 사용자의 프로세스는 `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`로 부모를 골라서 뜰 수 있다. 그러므로 process-tree 판정은 "**env 마커 위조처럼 싼 공격을 막는다**"는 수준이다. Linux도 같다(같은 사용자라면 ptrace 등이 가능하다). smon callerGuard의 요구(G5: 마커를 믿지 말 것)는 이 수준으로 충족된다고 본다. **[결정]** smon-mgr 확인.
- 다른 길로 검토한 것: ConPTY 콘솔에 붙은 프로세스 목록(`GetConsoleProcessList`). 세션 소속을 직접 알려 주지만, node-pty의 console-list 경로는 headless에서 `AttachConsole failed`로 깨진다(`kill.ts` 주석). Job Object에 세션 트리를 넣고 `IsProcessInJob`으로 판정하는 방법은 가장 단단하지만 네이티브 호출이 필요하다. 둘 다 2단계 후보로 둔다.

### 3.3 프로세스 정보를 어디서 얻나 (단계적으로)

| 단계 | 출처 | 장점 | 단점 |
|---|---|---|---|
| 1 (추천 출발점) | `Get-CimInstance Win32_Process` 한 번으로 `ProcessId, ParentProcessId, CreationDate` 스냅샷을 얻는다(`powershell -NoProfile -NonInteractive`) | 네이티브 의존이 없다 | PowerShell 기동이 수백 ms일 것으로 본다(**[실측]**). router가 스냅샷을 짧게(예: 1초) 캐시한다 |
| 2 | FFI(koffi 같은 prebuild)로 `CreateToolhelp32Snapshot` + `GetProcessTimes` | 빠르다(ms) | 새 네이티브 의존(ABI, 설치 파일 W-C와 엮인다). **[결정]** |
| 2' | Job Object 소속 판정 | pid 재사용과 부모 위조에 강하다 | 네이티브 호출이 필요하다. host가 세션을 Job에 넣어야 한다 |

- `wmic`은 deprecated라 쓰지 않는다.
- callerGuard는 지금 동기 API다. v1의 `identifyProcess`는 async이므로 smon 쪽에서 바꿔야 한다(interface-v1 §1.2, smon-mgr 결정 사항). 이것은 이미 알려져 있다.

### 3.4 시험

- 순수 함수 `walkAncestors(snapshot, pid, roots)`는 Linux 단위 시험으로 고정한다. 경우: 정상, pid 재사용(생성 시각이 뒤집힘), 사슬 순환, 루트 없음, `.cmd` 래핑으로 루트가 `cmd.exe`인 경우.
- winbox **[실측]**: 세션 안의 claude/node 자식 pid → 세션 이름. 세션 밖의 pid → null. 세션 안에서 띄운 detached 손자 pid → 세션 이름(부모가 살아 있을 때). 부모가 죽은 뒤 → null 또는 세션 이름을 기록한다(정책을 정한다).

---

## 4. 작업 순서 제안 (W-A 단계 1~2)

| # | 작업 | 저장소 | 의존 |
|---|---|---|---|
| A1 | 재접속(§2.3): PipeClient 끊김 감지, ConPtyCore wire 초기화 | supervisor → backend | **backend 완료** `3bd2585`. supervisor 0.4.0-beta.0 PipeClient의 socket `close`를 그대로 쓴다. 남은 일(supervisor): PipeClient가 끊기면 진행 중 요청을 reject하고 `onClose(cb)`를 연다. backend는 `onClose`가 있으면 그것을 먼저 쓴다 |
| A2 | O1 host 자동 종료와 레지스트리 정리(§2.5) | supervisor | D2(대기 중. 지금 기울기: 바로 내림, host가 내려간 뒤의 logStop 오류는 허용) |
| A3 | 기동 단일화와 종료 코드(§2.1), `shutdown {scope}`, idle 종료(§2.4). backend: ConPTY 확장 `shutdownSupervisor({scope})`(D4. CLI는 sesh-mgr) | supervisor → backend | **구현됨(미게시)**: supervisor `11ae166`(잠금 pipe `<pipe>-wd`, 종료 코드 0/75/76, 재시작 backoff, `shutdown{scope}` + 기능 `shutdown.scope`, idle 종료, POSIX에서 살아 있는 소켓을 빼앗지 않음). backend `shutdownSupervisor`(자동 기동 안 함, `'all'`은 `shutdown.scope` 필수). D3 결정됨. 남은 일: [실측] Windows pipe 두 번째 listen이 EADDRINUSE인지, detached router의 `exit` 이벤트·종료 코드가 watchdog에 오는지. 기본 로그 경로(§2.1 마지막 항목)는 아직 하지 않았다 |
| A4 | hello 확장과 세션별 기능(§2.2) | supervisor → backend | A3 |
| A5 | R-LAUNCH 보강(§1.1, §1.2). **D1**: `.cmd`/`.bat`로 해석됐고 인자에 cmd 특수문자가 있으면 거절한다(fail-closed, `InvalidOption`, 오류 메시지에 거절한 문자를 표시). **D1 후속 ②**: 같은 이름의 `.exe`가 있으면 `.cmd` shim보다 먼저 쓴다(절대 경로 `.cmd`의 같은 디렉터리 `.exe` 포함, §1.2). A1 다음에 진행한다 | backend | **backend 구현됨**(D1 거절, ② `.exe` 우선, 합친 env PATH). D1 결정됨. **Windows E1 전 조건**: ① claude 어댑터 win32 파일 방식(adapter-mgr), ② `.exe` 우선(이 항목). [실측] `$PATH:`, 실제 cmd 동작, W1-L1 |
| A6 | G5 1단계(§3): `identify` op, 부모 프로세스 체인과 생성 시각 확인, CIM 스냅샷 | supervisor → backend | D5 결정됨(1단계만. 네이티브는 2단계, 별도 오너 승인) |
| A7 | **D6**: pipe 이름에 사용자 이름을 넣고(§2.1), **pipe DACL을 현재 사용자 SID로만 제한**한다(control, host, 잠금 pipe 모두). 옛 이름은 0.5.x beta 동안만 지원한다(§2.6). 고아 O2·O3 | supervisor → backend | A4. [실측] Node `net` 서버 pipe에 DACL을 거는 방법(Node API에는 없음 → 네이티브가 필요한지 확인. 필요하면 D5 2단계와 같이 오너 승인을 받는다) |

- A1~A4는 W1(bracketed paste 실측) 결과와 독립이다. W1의 영향은 0.5.0-beta.1/0.4.0-beta.1에 따로 들어간다.
- winbox 실측 항목은 한 번에 모아서 돌린다(W1 스크립트처럼 `scripts/` 아래에 준비한다). 켜는 일은 comp-mgr를 거친다.

## 5. 결정

### 결정됨 (2026-10-31, 오너, comp-mgr 경유)

| # | 결정 | 반영 |
|---|---|---|
| D1 | `.cmd`/`.bat` 인자에 cmd 특수문자가 있으면 **거절한다**(fail-closed). 오류에는 거절한 문자를 표시한다 | §1.2 선택지 (a), A5 |
| D5 | G5는 **1단계로 부모 프로세스 체인과 생성 시각을 확인**한다. 네이티브 방식(FFI, Job Object)은 2단계에서 **따로 오너 승인**을 받는다 | §3.2, §3.3 단계 1, A6 |
| D4 | 전체 종료는 **isesh의 별도 하위 명령**으로 둔다(예: `isesh backend shutdown --all`). sesh-cli가 `shutdownSupervisor({scope:'all'})`를 부른다. 실행 전에 대상 세션 수와 이름을 보여 주고, `--yes`가 없으면 확인을 받는다. tmux에서는 "지원 안 함"을 안내하고 끝낸다(`kill-server`로 대신하지 않는다). sesh-cli minor로 **sesh-mgr가 구현**한다. backend는 확장 API만 제공한다 | §2.4, A3 |
| D6 | pipe 이름에 **사용자 이름을 넣는다.** 옛 이름은 **0.5.x beta 동안만** 지원한다. 조건: **pipe DACL을 현재 사용자 SID로만 제한한다.** 이름은 충돌을 피하려는 것이고, 보안은 DACL이 맡는다 | §2.1, §2.6, A7 |
| D3 | (2026-10-31, win-dev) 할 일이 없으면 자동 종료한다. 세션 0개가 **30분** 계속되면 router가 종료 코드 0으로 끝나고 watchdog도 끝난다. 기본 30분, `IST_SUPERVISOR_IDLE_MIN`으로 바꿀 수 있다(0 = 끔) | §2.4, A3 |

### 대기 (매니저 답을 모으는 중, win-dev)

| # | 질문 | 지금 기울기 |
|---|---|---|
| D2 | 프로그램이 끝난 세션: host를 바로 내릴지, 끝난 뒤 화면 읽기를 위해 유예할지 (§2.5 O1) | 바로 내린다. host가 내려간 뒤의 `logStop` 오류는 허용한다 |
