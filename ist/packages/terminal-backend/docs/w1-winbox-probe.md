# W1 실측: ConPTY에서 bracketed paste가 conhost를 통과하는지, 키 바이트가 그대로 가는지

- 상태: **준비만 함** (2026-10-31, win-dev-backend). winbox는 켜지 않았고 실행한 적도 없다.
- 실행 시점: 오너가 정한다. winbox는 머신 자원 때문에 켜지 말라는 지시가 있다.
- 대상 코드: terminal-backend `4889b32` (v1 ConPtyCore), conpty-supervisor `8a08bf8` (hello). 둘 다 미게시, 미push.
- 스크립트: `scripts/w1/probe.mjs` (드라이버), `scripts/w1/echo-app.mjs` (세션 안에서 받은 바이트를 기록하는 앱).

## 0. 무엇을 확인하나

v1 `pasteText`는 ConPTY에서 "supervisor가 앱의 DECSET 2004를 보고 있으면 `ESC[200~ … ESC[201~`로 감싸 한 번에 write"한다
(`Supervisor.sendText`, supervisor `src/Supervisor.ts:485`). 이 동작이 실제 앱에 닿으려면 conhost에서 두 가지가 지켜져야 한다.

1. **출력 쪽**: 앱이 출력한 `ESC[?2004h`가 conhost를 지나 pty 출력 스트림에 나와야 한다. 그래야 supervisor의 xterm 화면 모델이 bracketed 모드를 안다.
   conhost가 이 모드를 자기가 처리하고 삼키면 supervisor는 감싸지 않는다.
2. **입력 쪽**: supervisor가 pty에 쓴 `ESC[200~`가 conhost의 입력 파서와 앱의 콘솔 입력 읽기(node/bun은 libuv)를 거친 뒤에도 그대로 앱에 도착해야 한다.

키도 같은 경로를 지난다. supervisor `keyNameToBytes`가 쓴 바이트(예: Home = `1b5b317e`)가 conhost에서 INPUT_RECORD로 바뀌고 libuv가 다시 VT로 바꾸는 과정에서 다른 바이트가 될 수 있다.

echo-app은 node 앱이다. raw 모드로 stdin을 읽어서, libuv를 거친 뒤 **앱이 실제로 받은 바이트**를 기록한다.
claude.exe(bun/node)와 같은 종류의 입력 경로라서 대표성이 있다. 다른 런타임(예: PowerShell 앱)은 이번 범위가 아니다.

## 1. 준비 (Linux에서. winbox는 끈 채로)

```bash
# 1) supervisor tarball (8a08bf8, hello 포함). version 필드는 0.3.0-beta.1 그대로라도 상관없다(hello 유무는 코드로 판정)
cd experimental/conpty-supervisor && npm run build && npm pack --pack-destination /tmp/claude-1000/w1
# 2) backend tarball (4889b32, /conpty에 ConPtyCore 포함)
cd packages/terminal-backend && npm run build && npm pack --pack-destination /tmp/claude-1000/w1
# 3) 스크립트
cp packages/terminal-backend/scripts/w1/*.mjs /tmp/claude-1000/w1/
# 4) 안전 확인: 실행 없이 케이스와 기대 바이트만 출력
node /tmp/claude-1000/w1/probe.mjs --plan
```

`npm pack`은 로컬 tarball을 만드는 것뿐이고 레지스트리 게시가 아니다. 게시는 W1 결과를 반영한 뒤 따로 한다.

**Linux 리허설 결과 (2026-10-31, winbox 없이):** 위 절차대로 tarball 두 개를 scratch 디렉터리에 설치했다
(Linux에서는 supervisor의 `os:["win32"]` 때문에 `npm i --force --omit=optional`이 필요하다. winbox에서는 필요 없다).
`node probe.mjs --self-test`(가짜 pty, 바이트를 그대로 통과시키는 이상적인 터미널)에서 9개 케이스가 모두 PASS였다 (hello protocol 1).
고장 주입도 확인했다: `W1_FAKE=strip`(입력 쪽에서 마커를 먹음)이면 P1이 FAIL-B, `W1_FAKE=swallow`(출력 쪽에서 2004를 삼킴)이면 P1이 FAIL-A로 판정된다.
리허설은 드라이버와 판정 로직만 검증한다. conhost에 대해서는 아무것도 알려 주지 않는다.
참고: 이 저장소의 `node_modules`에 있는 supervisor는 0.3.0-beta.1(hello 없음)이다. 그 상태로 돌리면 protocol 0이라서 paste와 키 케이스가 모두
`CapabilityUnsupported`로 멈춘다(의도된 fail-closed 동작). 그래서 winbox에는 반드시 `8a08bf8` tarball을 설치해야 한다.

## 2. winbox에서 실행 (오너가 시점을 승인한 뒤)

```powershell
# 새 빈 디렉터리. 실사용 설치본(전역 isesh 등)과 섞지 않는다
mkdir C:\w1; cd C:\w1
copy <전달된 파일들> .
npm init -y
npm i .\ist-conpty-supervisor-*.tgz .\ist-terminal-backend-*.tgz node-pty@^1.1.0
node probe.mjs --plan                      # 케이스 확인
node probe.mjs --self-test                 # 드라이버 점검 (가짜 pty, 9/9 PASS여야 하고 hello protocol 1이어야 함)
node probe.mjs                             # A: direct, 기본 conpty (system conhost)
node probe.mjs --conpty-dll                # B: direct, node-pty 동봉 conpty.dll
```

- 로컬 tarball 설치에는 `npm i`를 쓴다. 레지스트리 패키지가 아니라서 glpkg를 쓸 수 없다. 이 디렉터리는 시험이 끝나면 지운다.
- direct 모드는 supervisor를 **프로세스 안에서** 띄운다. ConPTY와 conhost는 실제 것이고 daemon, pipe, 백그라운드 프로세스는 없다.
  세션 이름 네임스페이스는 `istw1--`이고, 끝나면 세션을 모두 kill한다.
- (선택) C: daemon 경로까지 보려면 다른 콘솔에서 **일반 daemon**만 띄운다. watchdog/router는 쓰지 않는다:
  ```powershell
  $env:IST_SUPERVISOR_PIPE='\\.\pipe\ist-w1-probe'; node node_modules\@ist\conpty-supervisor\dist\daemon.js
  # 다른 콘솔에서: node probe.mjs --mode daemon --pipe \\.\pipe\ist-w1-probe
  # 끝나면 daemon 콘솔에서 Ctrl-C
  ```
  probe는 daemon을 직접 띄우지 않는다(`autoStartDaemon:false`). daemon 모드에서는 supervisor 내부 진단 값(diag)이 `n/a`다.
- 옵션: `--only P1,K1`(일부만 실행), `--settle 1500`(느린 머신용 대기 시간), `--out <dir>`.

## 3. 결과 회수

각 실행이 `w1-out-<시각>/`에 남기는 것:
- `results.json`: 환경(OS build, node/libuv, node-pty·supervisor·backend 버전, hello, capabilities), 케이스별 기대/수신 hex, diag, 화면 캡처
- `summary.md`: 판정 표 (보고에 그대로 붙인다)
- `<case>.jsonl`: 앱이 받은 원본 청크 (첫 줄은 header)

A, B(필요하면 C)의 `summary.md`와 `results.json`을 win-dev로 보낸다.

## 4. 케이스와 판정 기준

| ID | 내용 | 기대 (앱이 받는 바이트) |
|---|---|---|
| P1 | 앱이 2004를 켠 상태에서 `pasteText('line1\nline2')` | `ESC[200~` `line1` `\r` `line2` `ESC[201~` |
| P1s | P1 + `submit` | P1 뒤에 `\r` |
| P2 | 앱이 2004를 켜지 않은 상태에서 paste | `line1\rline2` (마커 없음) |
| P3 | 200줄 약 11KB 유니코드(한글, 이모지, 탭, `;`, 따옴표, `$()`) paste | 마커 한 쌍 안에 내용 전체, 바이트 동일 |
| P4 | paste 두 번 연속 | 마커 쌍 두 개, 순서 유지 |
| T1 | `typeText('Enter;; é한🚀')` | UTF-8 바이트 그대로 |
| K1 | 키 30개를 하나씩 `pressKeys` (일반 모드) | 각 키 = `keyNameToBytes(k)` (`--plan` 출력 참고) |
| K2 | 앱이 DECCKM(`?1h`)을 켠 상태에서 방향키, Home, End | 방향키는 `ESC O A` 형태 |
| K3 | `pressKeys(['Down','Down','Enter'])` 한 번 호출 | 이어 붙인 바이트 |

paste 판정 (`probe.mjs`의 `pasteVerdict`):
- **PASS**: 수신 바이트가 기대값과 정확히 같다.
- **FAIL-A**: 앱이 2004를 켰는데 supervisor 화면 모델은 `bracketedPasteMode=false`다. conhost가 출력 쪽에서 `?2004h`를 삼켰다는 뜻이고, 그래서 감싸지 않았다.
- **FAIL-B**: supervisor는 감쌌는데 앱에 `ESC[200~`가 도착하지 않았다. conhost나 libuv가 입력 쪽에서 마커를 먹었거나 다른 바이트로 바꿨다.
- **FAIL-C**: 마커는 기대대로인데 내용이 다르다 (쪼개짐, 순서 바뀜, `\r`/`\n` 변환, 인코딩).
- **FAIL-D**: 앱이 2004를 켜지 않았는데 마커가 들어왔다.

키 판정: 키별로 PASS/DIFF를 매긴다. DIFF는 기대/수신 hex를 남긴다. 의미가 같은 다른 표기(예: Home `1b5b317e`가 `1b5b48`로 옴)인지,
아예 다른 키인지는 사람이 판단한다. **W1 합격은 P1, P1s, P2, P3, P4, T1이 PASS이고, K1~K3의 DIFF가 0건이거나 모두 "같은 의미의 다른 표기"인 경우다.**
A(system conhost)를 기준으로 판정한다. 실제 경로의 기본값이 `useConptyDll=false`이기 때문이다. B는 차이가 있을 때 원인을 가르는 참고 자료다.

## 5. W1 결과가 바꿀 수 있는 v1 표면과, 바뀔 때 고칠 곳

게시(supervisor 0.4.0-beta.0 → backend 0.5.0-beta.0) 전에 반영할 후보다. **결과가 PASS면 아무것도 바꾸지 않는다.**

| # | 결과 | 영향받는 v1 표면 | 고칠 곳 |
|---|---|---|---|
| S1 | **FAIL-A** (출력 쪽에서 2004를 삼킴) | capability `input.bracketedPaste`의 의미. 지금 ConPTY는 daemon의 `sendText.bracketed` 기능 선언만으로 true를 준다. 그런데 실제로는 절대 감싸지 못한다 | supervisor: 앱 모드 추적을 conhost에 기대지 않는 방식으로 바꾼다. 예: 입력 쪽 마커가 통과한다면(FAIL-B 아님) 2004 추적 없이 항상 감싸는 `sendText{bracketed:'always'}` 모드, 그리고 `protocol.ts` 기능 이름 `sendText.bracketedAlways` 추가. backend: `PasteOptions`에 `bracket?: 'auto' \| 'always'` 추가를 검토 (`src/v1/types.ts:92`, ConPtyCore `pasteText` `src/v1/conpty/ConPtyCore.ts:537-552`, TmuxCore는 `paste-buffer -p` 대신 `-p` 없이 마커를 직접 넣는 방식이 필요해서 `src/v1/tmux/TmuxCore.ts:387~`) |
| S2 | **FAIL-B** (입력 쪽에서 마커를 먹음) | ConPTY는 bracketed paste를 할 수 없다. 그러면 `input.bracketedPaste`는 ConPTY에서 **false**여야 한다(R-CAP). 그 경우 이걸 필수로 선언한 send-retry/messenger는 Windows에서 시작할 때 실패한다 | supervisor `protocol.ts:70`: win32에서 `sendText.bracketed`를 광고하지 않거나 의미를 좁힌다 (protocol 2). backend `ConPtyCore.capabilities()` `:238`. 대체 경로가 필요하다: 여러 줄을 한 덩어리로 넣는 다른 방법(예: 줄바꿈을 앱이 submit으로 보지 않는 키로 보내기). 이 경우 v1에 새 capability가 생긴다 (예: `input.atomicPaste`, 이름 미정). **v1 소비자 계약이 바뀌므로 오너와 msg-mgr 확인이 필요하다** |
| S3 | **FAIL-C** 줄바꿈 | `pasteText`의 줄바꿈 정규화(`\n`→`\r`, `ConPtyCore.ts:550`)가 bracketed 안에서 맞지 않는 경우 (예: 앱이 마커 안의 `\r`을 submit으로 받음) | 마커 안에서는 `\n`을 유지하고 마커 밖(2004 꺼짐)에서만 `\r`로 바꾸게 고친다. 시그니처는 그대로. tmux `paste-buffer`도 기본으로 `\n`→`\r`을 하므로 두 backend의 문서화된 의미를 맞춘다 |
| S4 | **FAIL-C** 쪼개짐/순서 (P3, P4) | `pasteText`가 원자적 1회 write라는 계약 | supervisor `sendText`: 큰 텍스트를 conhost 입력 버퍼 한도 안에서 마커를 유지한 채 나눠 쓴다. v1 표면 변경은 없다. 한도가 있으면 문서와 `InvalidOption`(최대 길이)을 추가할 수 있다 |
| S5 | P1s의 Enter가 마커와 붙어서 무시됨 | `PasteOptions.submit` | `ConPtyCore.ts:552`: 마커 뒤 Enter 전에 대기를 넣거나 `submitDelayMs` 옵션을 추가 (tmux 쪽도 같은 옵션으로 맞춘다) |
| S6 | K1/K3 DIFF (다른 키로 도착) | `pressKeys` 어휘 (`KEY_NAMES`, `src/v1/validate.ts:172`)와 `input.keyNames` | supervisor `keys.ts` 바이트 표를 고친다 (예: conhost가 알아보는 형태로). 고칠 수 없는 키는 v1 `KEY_NAMES`에서 빼거나, ConPTY 전용 거부 목록으로 `InvalidOption`을 낸다. 키별 capability는 만들지 않는 것을 기본으로 한다 |
| S7 | K2 DIFF, diag `applicationCursorKeysMode=false` | 방향키가 앱 모드에서 틀림 (conhost가 `?1h`를 삼킴) | supervisor 키 표가 DECCKM을 conhost 기준으로 판단하게 고친다. v1 표면 변경은 없다 |
| S8 | T1 DIFF | `typeText`의 "raw write" 의미 | 변환 규칙을 문서화하거나 supervisor에서 보정한다. 시그니처는 그대로 |
| S9 | B(conpty.dll)만 PASS | 기본값 `useConptyDll` | ConPtyCore/daemon 기본값을 바꿀지 결정한다 (`ConPtyCoreOptions.useConptyDll`, daemon `IST_SUPERVISOR_CONPTY_DLL`). 표면 변경은 없고 기본값만 바뀐다 |

공통 원칙:
- capability 이름과 의미를 바꾸면 supervisor `PROTOCOL_VERSION`을 2로 올린다. 이전 의미로 광고하는 daemon(protocol 1)은 그 기능이 없는 것으로 취급한다.
- 어떤 경우에도 "할 수 있는 만큼만 하고 성공"은 넣지 않는다 (R-CAP).
- S1과 S2는 v1 소비자 계약(`PasteOptions`, capability 목록)을 바꾼다. 나머지는 구현이나 기본값만 바뀐다.

## 6. 추가 항목 W1-L1: `tda-worker` 프로필로 `claude.cmd` 시작 → 거절 확인 (스크립트 준비됨, 실행 안 함)

- 배경: W-A D1(`docs/w-a-design.md` §1.2, §5). `.cmd`/`.bat`로 해석된 명령의 인자에 cmd 특수문자(`& | < > ^ % ! "`, CR, LF. `"`는 짝이 맞아도)가 있으면 backend가 거절한다(fail-closed, `InvalidOption`, 거절한 문자를 표시). sesh-mgr 확인으로는 claude 어댑터가 system prompt를 argv에 넣는다. 그래서 대부분의 프로필에서 Windows `claude.cmd` 시작이 이 규칙에 걸린다.
- 목적: (1) 실제 프로필의 argv가 규칙에 걸리는지, 어느 문자 때문인지 확인한다. (2) 거절이 spawn **전에** typed error로 나는지(세션이 생기지 않는지) 확인한다. (3) 규칙이 없는 경로(0.5.0-beta.0)에서 cmd가 그 argv를 실제로 어떻게 해석하는지 기록한다. 규칙이 왜 필요한지 보여 주는 근거가 된다.
- 전제: A5(거절 규칙)가 들어간 backend tarball(0.5.0-beta.1 예정). 그리고 winbox에 `claude.cmd`(npm 전역 shim)가 있어야 한다. claude에 로그인할 필요는 없다. 시작 직후 kill한다.
- 입력: claude 어댑터가 `tda-worker` 프로필로 만드는 `LaunchSpec.argv`. 얻는 방법(어댑터의 dry-run 출력 등)은 sesh-mgr에 확인한다. **실제 system prompt 내용은 결과 파일에 남기지 않는다.** 거절된 문자 목록과 인자 길이만 남긴다.

| ID | 실행 | 기대 |
|---|---|---|
| L1a | A5 backend: `createSession('w1l1', { argv })` (`tda-worker` argv) | spawn 전에 `InvalidOption`, 메시지에 거절한 문자가 나온다. `listSessions()`에 `w1l1`이 없다 |
| L1b | A5 backend: 특수문자 없는 argv(`['claude', '--version']`) | 거절되지 않는다. `claude.cmd`로 해석되어 시작되고, 출력에 버전이 보인다. 그 뒤 kill한다 |
| L1c | 0.5.0-beta.0 backend(규칙 없음): L1a와 같은 argv, **시작 직후 kill** | 기록만 한다: 화면 첫 20줄, 실제로 시작된 프로세스. cmd가 argv를 잘랐거나 다른 명령으로 해석한 흔적이 있는지 본다 |

| L1d1 | `.exe` 직접 실행: `node argv-echo.mjs <log> --system-prompt-file <공백 경로> --settings <공백 경로>` | argv-echo가 받은 인자가 보낸 4개와 같다(공백 경로가 인자 1개로 유지) |
| L1d2 | 공백 있는 디렉터리의 절대 경로 `.cmd` shim(`l1shim.cmd` = `@"node" "argv-echo.mjs" %*`), 같은 인자 | 같다(`cmd /c`를 거쳐도 인용 보존) |
| L1d3 | 논리 이름 `l1shim`, 그 디렉터리는 `LaunchSpec.env.PATH`에만 있음 | 같다(합친 env PATH로 해석, A5 b) |
| L1d4 | 절대 경로 `l1sib.cmd`(실행되면 `CMD-RAN` 출력) 옆에 `l1sib.exe`(node 복사본) | `l1sib.exe`가 실행된다(argv-echo의 execPath). `CMD-RAN`이 보이면 FAIL(A5 ②) |
| L1e | `where.exe`로 `claude`, `$PATH:claude`, `node`, `$PATH:node` 조회 | 기록만 한다(§1.1 `$PATH:` [실측]). 파일 이름과 디렉터리만 남긴다 |

- 판정: L1a, L1b, L1d1~d4가 기대대로면 PASS다. L1c, L1e는 판정하지 않는다(근거 기록용).
- L1d는 `%TEMP%` 아래에 `W1L1 dir with space`를 만들고 끝나면 지운다. 사용자 이름에 공백이 없어도 디렉터리 이름에 공백이 있으므로 같은 경우를 확인한다.

### 6.1 실행 (win-dev-winbox, VM에서)

스크립트: `scripts/w1l1/probe.mjs`(드라이버), `scripts/w1l1/argv-echo.mjs`(세션 안에서 받은 argv를 기록).

```bat
:: 1) scratch 설치 두 벌 (레지스트리 게시본)
mkdir C:\w1l1\new && cd /d C:\w1l1\new && glpkg install @ist/terminal-backend@0.5.0-beta.1 @ist/conpty-supervisor
mkdir C:\w1l1\old && cd /d C:\w1l1\old && glpkg install @ist/terminal-backend@0.5.0-beta.0 @ist/conpty-supervisor
:: 2) 스크립트 복사 → C:\w1l1\scripts\{probe,argv-echo}.mjs
:: 3) argv 파일: claude 어댑터가 tda-worker로 만드는 LaunchSpec.argv(JSON 문자열 배열, sesh-mgr에서 받음) → C:\w1l1\argv.json
:: 4) 사전 확인(아무것도 시작하지 않음): 무엇이 거절되는지
cd /d C:\w1l1\new && node ..\scripts\probe.mjs --check --argv-file ..\argv.json
:: 5) 본 실행
cd /d C:\w1l1\new && node ..\scripts\probe.mjs --argv-file ..\argv.json --only L1a,L1b,L1d1,L1d2,L1d3,L1d4,L1e
cd /d C:\w1l1\old && node ..\scripts\probe.mjs --argv-file ..\argv.json --only L1c
```

- 기본은 `--mode direct`(프로세스 안의 Supervisor, daemon 없음)다. 실행 중인 daemon에 붙이려면 `--mode daemon --pipe <path>`(자동 기동 안 함).
- 결과: `w1l1-out-<시각>\results.json`, `summary.md`. argv 내용은 남기지 않는다(argc, 인자 길이, 거절된 문자만). L1c 화면은 argv 조각이 들어간 줄을 가리고 첫 20줄만 남긴다. 결과 두 폴더를 win-dev에 보낸다.
- 어댑터가 파일 방식(①)으로 바뀐 뒤의 argv라면 L1a는 `NOT REJECTED`가 정상이다. 이때는 `--check` 결과와 함께 "파일 방식 argv"라고 적어 보낸다.
- Linux 리허설(2026-10-31): `--plan`, `--check`(특수문자 argv → `REJECTED InvalidOption` 7문자, 공백 경로 argv → `NOT REJECTED`), 비 win32 거부(exit 2), argv-echo 단독 실행을 확인했다. 실제 spawn 경로는 winbox에서만 확인된다.

- 이 항목의 결과는 claude 어댑터의 파일 방식 전환 조건(오너 상신 중)에 대한 근거로 win-dev에 보낸다.
