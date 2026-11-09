# 설계: key 명령 지문 확인(③a) · escalation 게이트(③b, ⑤)

- 상태: 확정 (2026-11-04, comp-mgr 결정 decision-key-gate-20261031 반영). 구현: 0.8.0 (main). 0.7.4-beta.0은 게시하지 않고 0.8.0 stable에 합침. 아래 §0의 줄 번호는 초안 r3 작성 시점(main=6c69af3) 기준. (이력: r2 handoff-cli-smon-interface §2/§3/§5/§6/§7, r3 handoff-cli-smon-fields, sig=명령 지문 §1.2/§2.1/§5 R1·R2/Q7)
- 대상: @ist/messenger-cli `imessenger key` (+ deprecated `approve` / `approve-key`)
- 작성: msg-mgr-cli, 2026-10-31

---

## 0. 현재 동작 (근거)

| 단계 | 위치 | 내용 |
|---|---|---|
| 입력 잠금 | commands.ts:224 `resolveOrFail` | 대상별 input lock (key 3s 대기) |
| 시작 화면 | commands.ts:277 `stableCapture` | `--force`면 **생략** |
| 열린 창 guard | sendGuard.ts:115 `checkApproveAllowed` | detector → 화면. `--force`면 **생략** |
| 첫 키 직전 재확인 | dialogRecheck.ts:128 `recheckDialog` | 2회 캡처, 시작 화면과 fingerprint 같아야 함. `--force`면 **생략** |
| `--expect` | keyCommand.ts:115 `planExpect`, :167 `checkExpect` | 확정키 직전 **포커스 줄/옵션 줄만** 확인 |
| 호출자 | commands.ts:688 `resolveCaller`, callerGuess.ts | 로그 기록용일 뿐 판정에 쓰지 않음 |

빈틈:
1. `--expect "Yes"`는 옵션 줄만 봄 → 모든 확인창에 맞음. 무엇을 승인하는지 확인 안 됨 (16:24 lgs-mgr 게시 건).
2. fingerprint 비교는 **첫 키 전 한 번**만. `Down … Enter`처럼 키가 여러 개일 때, 중간에 창이 닫히고 다른 창이 뜨면 뒤쪽 키(확정키)가 새 창에 들어감 (msg-mgr 중계가 남는 위험).
3. `--force`가 guard, 재확인, fingerprint를 모두 건너뜀.
4. escalation 상태를 보지 않음. 누가 눌러도 통과함.

---

## 1. ③a `--expect-command "<text>"` (명령 지문)

### 1.1 본문 자르기
- **재사용**: `@ist/messenger-status` 0.5.0-beta.3의 `parseDialog(pane)`를 씀 (`DialogInfo.command` / `title` / `kind` / `fingerprint`).
  - 명령 영역 = 점선 프레임(`╌┄┈` ×10 이상) 사이 줄들. 테두리를 빼고 `\n`으로 이음 (status dialog.ts:102-121).
  - 프레임 위쪽이 스크롤로 밀려난 긴 명령은 `│` 프레임으로 보이는 끝부분만 들어옴. 이 경우를 `partial`로 표시해 달라는 요구를 status에 함 (§5).
  - `parseDialog.fingerprint`는 "cli re-check와 같은 값"으로 문서화되어 있음. cli의 `dialogRecheck.dialogFingerprint` 사본은 이것으로 바꿈 (한 곳에서 관리, smon과 같은 값 사용).
- `detectDialogScreen` (dim 인식, 원시 ANSI 캡처 `capture-pane -e` 필요)은 **열림 판정에는 쓸 만하지만 이번 범위에는 필수가 아님**. 지금 cli는 send-retry의 `detectDialog`(평문)를 씀. 0.8.x에서 "status 하나로 판정" 정리할 때 함께 바꾸자고 제안. 지문 비교는 평문 `parseDialog`로 충분함.
- 캡처는 지금처럼 `capture-pane -p` 하나. 명령이 잘린(partial) 경우에만 `-S -200`으로 위쪽까지 다시 캡처해서 프레임을 복원하는 것을 선택 사항으로 둠.

### 1.2 매칭 규칙
- 대상: `kind === 'command'`인 창의 `command`만. `title`(Claude가 쓴 설명, 예: "Publish sbot 2.6.11 without pushing")은 **대상이 아님**. 설명은 에이전트가 쓴 문장이라 지문이 될 수 없음.
- 정규화는 **smon `targetSig()`와 같은 함수 하나**로 함: `normalizeCommand(s) = s에서 모든 공백(\s)과 '│' 제거` (ANSI는 캡처 단계에서 이미 없음). 판정은 `normalizeCommand(expect) ⊂ normalizeCommand(command)`(부분 문자열). 줄바꿈이 토큰 중간을 자르는 경우(`glpkg pub|lish`)와 프레임 테두리가 남는 경우도 함께 해결됨. 같은 함수가 §2.1 sig 계산에도 쓰임.
- **대소문자 구분** (`--expect`와 다름). 명령은 대소문자가 의미를 가짐.
- 빈 문자열, 공백만 있는 값은 usage error (exit 1).
- 명령 프레임이 없는 창(`edit`, `question`, `yn`, `startup`)이면 불일치(exit 8). "dialog kind=edit: no command block"을 출력함. 편집 창용 `--expect-title`은 나중 과제로 둠.
- `partial`이고 지문이 보이는 부분에 없으면 불일치 (fail-closed).

### 1.3 확인 시점 (키를 하나도 보내기 전 + 확정키 직전)
1. **T0 시작 화면** (lock 뒤 `stableCapture`): 지문을 확인함. 불일치면 아무 키도 보내지 않고 exit 8. 늦게 실패해서 Down만 들어가는 일이 없도록 앞에서 거름.
2. **T1 첫 키 직전** (`recheckDialog`): 지금 있는 fingerprint 동일성 확인을 그대로 씀.
3. **T2 확정키 직전** (`planExpect` index, `--expect`가 없어도 계산): 다시 캡처해서 (a) **fingerprint가 T0와 같고** (b) 지문이 여전히 맞아야 함. Down/Up은 커서만 바꾸므로 fingerprint가 그대로임 (커서 기호는 빼고 계산함).
   - fingerprint가 다르거나 창이 닫혔으면 확정키와 그 뒤 키를 보내지 않음. 닫힘은 exit 7 `dialog-closed`, 다른 창은 exit 7 `dialog-changed`.
- **T2의 fingerprint 고정은 `--expect-command` 유무와 상관없이 항상 켬** (빈틈 2 해결. msg-mgr 중계 위험 대응). 시작 화면에서 창을 인식하지 못한 경우(codex 등)는 지금처럼 skipped.

### 1.4 `--expect`(옵션 줄)와 같이 쓸 때
- 둘 다 맞아야 함 (AND). T2에서 **같은 캡처 하나로** 두 가지를 판정함. 판정 순서는 fingerprint → 명령 지문 → 옵션 줄.
- 실패 메시지와 로그에서 어느 쪽이 틀렸는지 구분함: `reason: expect-command-mismatch | expect-mismatch | dialog-changed | dialog-closed`. exit 코드는 8(지문/옵션), 7(닫힘/바뀜)을 그대로 씀.
- `--expect-command`만 쓰고 `--expect`가 없을 때도 T2는 확정키 위치(planExpect)에서 실행함.

### 1.5 `--force`와의 관계 (바뀌는 점)
- `--force`는 "열린 창 감지(guard) 생략"**만** 함. `--expect-command`, `--expect`, escalation 게이트(§2)는 **건너뛰지 않음**.
- `--force`와 `--expect-command`를 같이 쓰면 시작 화면 캡처를 함. 명령 프레임이 없으면 불일치로 처리함.

### 1.6 추가 옵션 (선택)
- `--expect-dialog <12hex>`: smon escalation JSON이나 `imessenger pending`에서 받은 fingerprint를 T0/T2에서 정확히 비교함. 가장 강한 고정 수단이고 중계하는 쪽에 권장함.
- `--escalation <id>`: live(§5 R1)에 그 id의 escalation이 없으면(해소됨/사라짐) 거부함 (이미 처리된 승인을 다시 보내는 것 방지).

### 1.7 로그 (event log 추가 필드)
`expectCommand`, `expectCommandMatched`, `dialogFp`(T0), `dialogFpConfirm`(T2), `dialogKind`, `gate`(§2 결과)

---

## 2. ③b escalation 게이트: deny/uncertain(escalated) 창은 smon + 지정 승인자만

### 2.1 판정 (guardedSend 안, 즉 key/approve/approve-key 공통)
```
T0 화면 → d = parseDialog(pane)
mySig = d.kind=='command' && d.command && !d.commandPartial
        ? 'ts1:' + sha256(normalizeCommand(d.command)).hex[0:16]    // = smon-core targetSig()
        : null                                                       // partial / 명령 없음
live = merge(~/.ist/smon/live/*.json 중 fresh)    // §5 R1
E = live.sessions 중 session==target && state=='waiting' && waitingStatus=='escalated'
    && escalation.verdict ∈ {'deny','uncertain'} 인 항목들 (여러 파일·role에 나올 수 있음)
if E 가 비어 있지 않음:
     identity = resolveIdentity()                 // §3
     approvers = istate global approval-approvers.approvers   // §5 R4
     if identity ∉ approvers ∪ {smon}:
          거부 → exit 10 GATE_DENIED, 키 0개      // sig 일치/불일치/계산불가 모두 거부 (fail-closed)
     else (승인자):
          mySig != null && mySig ∈ E.sig 이어야 함  // 아니면 exit 10 (다른 창이거나 partial)
          --expect-command 필수 (없으면 exit 1 usage)
          (nonce 채택 시 --grant <nonce> 도 필수, Q6)
```
- 판정 기준: **sig = 명령 지문(smon이 escalate한 바로 그 명령인지, 기계 판정)**, **--expect-command = 호출자가 무엇을 승인하는지 밝힘(의도)**. 둘 다 같은 `normalizeCommand`를 씀. 창 정체(fp)는 §1.3 T0/T1/T2 고정이 따로 맡음.
- **command가 partial이면** mySig를 계산하지 않음 → sig 불일치로 처리. 비승인자는 어차피 거부되고, 승인자도 거부됨 (화면을 위로 다시 캡처하는 `-S` 복원이 되면 그때 통과).
- escalated 세션에서 화면 sig가 live sig와 다른 경우(smon 상태가 최대 10s 늦음)도 비승인자는 거부함. "smon state may lag; retry after ~10s"를 출력함.
- 새 exit 코드 **10 GATE_DENIED**. "Escalated dialog (rule …): only foreman-1 / smon may answer; read ~/.ist/smon/escalations/…"를 출력함.
- **예외**: `cancel`(Escape ×N)은 거부 방향이라 게이트를 거치지 않음. `key <s> Escape` **단독**도 허용함 (거부/닫기). Escape 외 키가 하나라도 섞이면 게이트 대상.
- `send` / `submit`은 이미 열린 창이 있으면 exit 5로 거부되므로 변경 없음.
- **이중 방어**: smon ④ `deterministicGate`가 deny/escalated 창이 있는 다른 세션을 대상으로 한 `imessenger key/approve` Bash 호출을 DENY→escalate함 (live를 못 읽으면 escalate). 즉 (1) 호출 측 Claude 확인창에서 smon이 막고 (2) messenger 게이트가 대상 측에서 다시 막음. 어느 한쪽이 꺼져도(self-watch off, smon 정지) 다른 쪽이 남음.
- live 파일 읽기는 messenger 쪽 비용이 작음 (디렉터리 1회 + 파일 N개, 0600이고 같은 uid라 읽을 수 있음). 3s lock 예산 안에서 끝남.

### 2.2 smon 상태를 읽을 수 없을 때 (fail 정책)
- stale 정의는 smon 계약을 따름: pid가 죽었거나 `lastUpdated`가 30초를 넘으면 그 파일은 버림. 별도 heartbeat는 두지 않음.
- fresh 파일이 있는데 JSON 파싱이 실패하거나 schema가 v1이 아님: **fail-closed** (exit 10)
- **fresh 파일이 하나도 없음** (smon이 꺼짐/멈춤) + 창이 `kind=command`: 기본은 **fail-closed. 단 approver/smon은 통과**. 다른 kind는 통과. → 오너가 결정할 항목 (Q1)
- 게이트를 켜고 끄는 것은 env가 아니라 istate durable 키(`approval-approvers` 존재 여부)나 설정 파일로 함. env로 끄는 길은 만들지 않음.

---

## 3. 호출자 식별 평가 (위조 가능성)

| 출처 | 현재 | 위조 | 판정에 쓸 수 있나 |
|---|---|---|---|
| `--from` / `--caller` 플래그 | 로그 전용 | 아무나 문자열을 넣을 수 있음 | ✗ |
| `IST_MESSENGER_FROM` / `_CALLER` env | 로그 전용 | `VAR=… imessenger` 한 줄로 바뀜 | ✗ |
| 부모 프로세스 추정 (callerGuess.ts) | 3단계까지 cmdline에서 `<pkg>@<ver>`를 찾음 | argv는 `exec -a`나 경로 이름으로 꾸밀 수 있음. 셸만 건너뜀 | △ (daemon인 smon 식별 보조) |
| `TMUX_PANE` env → 세션 (smon 1차 제안) | messenger-events fromSrc/fromTmux에 일부 있음 | env라 `TMUX_PANE=%N imessenger …`로 바뀜. 단, 실수로 틀릴 일은 거의 없음 | △ (pane 조상과 교차 확인용) |
| **tmux pane 조상 (cli 제안)** | 없음 | `tmux list-panes -a -F '#{pane_pid} #{session_name}'`의 pane_pid가 내 조상(/proc ppid 사슬)에 있으면 그 세션. env로는 바꿀 수 없음 | ○ (1차 판정으로 권장) |
| **`key --grant <nonce>` (smon 2차 제안, 선택)** | 없음 | smon이 escalation id에 묶인 일회성 nonce를 ESCALATE 메시지(승인자에게만 보냄)에 넣음. messenger는 live의 escalation과 대조하고 한 번 쓰면 무효로 함. 같은 uid라 nonce 저장소는 읽힐 수 있음 → 실수 방지용 | ○ (중계 중 엉뚱한 창 승인과 오래된 명령 재전송을 막는 데 효과적) |

결론:
- **모든 세션이 같은 Unix 사용자(crimson)와 같은 tmux 서버**에서 돌아감. 그래서 어떤 식별도 **보안 경계가 아님**. 같은 uid라면 `tmux send-keys`를 직접 쓰거나, 다른 세션에 `imessenger key …`를 입력해 그 세션이 실행하게 만들 수 있음.
- 그러므로 게이트의 목적은 **"규칙을 지키려는 에이전트의 실수와 오판 차단 + 우회 흔적을 남기는 감사"**로 정함. 악의적 우회를 막는 것은 범위 밖임. 실제 경계가 필요하면 승인자/smon을 별도 uid나 별도 tmux 소켓(권한 0700)으로 분리해야 함 (Q3).
- 판정용 identity 결정 순서: ① pane 조상 → tmux 세션 이름 (`TMUX_PANE`이 가리키는 세션과 다르면 `paneMismatch: true`를 기록하고 pane 조상 값을 씀) ② (pane 없음 = daemon) 조상 프로세스의 `/proc/<pid>/exe`와 cmdline 스크립트 경로가 smon 설치 경로 아래인지(realpath) ③ 그 외에는 `unknown` → 승인자 아님. `--from`/`--caller`/env는 **로그에만 남기고**, pane 조상 값과 다르면 `fromMismatch: true`를 기록함 (위조 시도 흔적).
- nonce(`--grant`)는 identity를 대신하지 않고 **추가 조건**임. 채택 여부는 Q6.

### 3.1 알려진 한계 (win32, 0.8.1 기록, QA H2)

- 신원 판정은 Linux 전용임: `/proc` 조상 사슬 + `tmux list-panes`. Windows에는 둘 다 없으므로 **모든 호출자(smon 포함)가 `unknown`**.
- 결과 (현재 동작, 그대로 둠 = fail-closed):
  - smon이 escalate한 명령 창, 또는 smon down(신선한 live 파일 없음) 상태의 명령 창: `key` / `approve*`는 누구든 exit 10. `--force`로도 넘을 수 없음.
  - 그대로 되는 것: `Escape`만 보내기, smon이 돌고 있고 escalate되지 않은 창, 명령 창이 아닌 창.
- 이 동작은 `escalationGate.test.ts` "win32 known limitation"이 고정함. 바꾸려면 win32 정책 결정(매니저가 올림)이 먼저임. 후보: Windows 프로세스 조상 추적(terminal-backend `identifyProcess`, win-integration W-A)으로 같은 순서의 판정을 구현.

---

## 4. ⑤ self-watch off여도 게이트 강제 + 우회 경로

### 4.1 강제 위치
- 게이트를 **imessenger 안**(`guardedSend` 공통 경로)에 둠. 매니저 self-watch나 프롬프트 규칙에 기대지 않음. 규칙 11은 문서이고 강제는 코드가 함.
- `--force`로 게이트를 끌 수 없음 (§1.5). 끄는 env도 만들지 않음.

### 4.2 우회 경로 정리

| 경로 | 지금 | 조치 |
|---|---|---|
| `key --force` | guard, 재확인, fp 생략 | guard만 생략. 게이트, 지문, T2 fp 고정은 유지 |
| `approve` (deprecated) | guardedSend 사용 | 같은 게이트 적용. `approve`는 지문 옵션이 없으므로 escalated 창에서는 **항상 거부** ("use key --expect-command"). 0.9.0에서 삭제 제안 |
| `approve-key` (deprecated) | guardedSend 사용 | 위와 같음 |
| `cancel` | 게이트 없음 | 유지 (거부 방향) |
| `tmux send-keys` 직접 | 막을 수 없음 | (1) smon: Bash `tmux send-keys`/`send-key`/`paste-buffer -t <다른 세션>` 명령을 tier D deny로 분류 (2) Claude Code 설정 `permissions.deny: ["Bash(tmux send-keys:*)", "Bash(tmux paste-buffer:*)"]` 배포 (워커/매니저 공통) (3) 사후 감지: escalated 창이 닫혔는데 승인자 identity의 messenger 이벤트(`gate:allowed`, 같은 fp)가 없으면 smon이 알림 |
| 라이브러리 직접 호출 (`@ist/basic-messenger` `tmux.sendKey`, `@ist/send-retry`, terminal-backend) | 게이트 없음 | 1차는 cli만. 게이트 판정 함수를 `@ist/messenger-status`(또는 새 `@ist/messenger-gate`)에 두고 다른 진입점도 같은 함수를 부르게 하는 것은 다음 단계 |
| 다른 세션에 `imessenger key` 명령을 입력해 실행시키기 | pane 조상 = 그 세션 | 승인자 세션(foreman-1)에 입력해 시키는 경우는 막을 수 없음. foreman-1 쪽 `send` 수신 규칙의 영역 |

---

## 5. smon / status에 대한 요구사항 (smon-mgr와 조율용)

기준: smon 기존 계약 **`~/.ist/smon/live/<pid>.json` v1** (smon-core `src/liveState.ts` 머리 주석, 0600, 10초 이하 간격으로 갱신). 새 파일은 만들지 않음 (handoff-cli-smon-interface, 10-31).

**R1 현재 상태 = live v1 읽기** — 확정 (smon-core 0.5.0-beta.2, schemaVersion 1, LiveEscalation += id/verdict/rule/target/sig)
- messenger는 `~/.ist/smon/live/*.json` 중 **fresh 파일 전부를 합침**. 한 세션이 여러 파일이나 role에 나올 수 있음.
- stale: pid가 죽었거나 `lastUpdated`가 30초를 넘으면 버림.
- 쓰는 필드: `sessions[].{session, role, state, waitingStatus, escalation}`. 게이트 조건은 `state=='waiting' && waitingStatus=='escalated'`.
- **smon에 요청할 additive 필드** (`sessions[].escalation`에 추가, v1 유지):
  - `id`: escalation id. 지금 .txt 파일 이름과 같은 형식 (예: `smon-mgr-sbot-20261031-083455-705`)
  - `verdict`: `'deny' | 'uncertain'`
  - `rule`: 예 `tierD:deny:remote-write:glpkg publish`
  - `target`: 명령 전문 (잘리지 않은 것). messenger가 `--expect-command` 실패 메시지에 보여 주는 용도. 판정 기준은 화면임
  - `sig`: 명령 지문 `ts1:` + 16hex (R2)
- `.txt`(`escalations/*.txt`)는 사람이 읽는 용도로 그대로 둠.

**R2 지문(sig) — 확정됨** (handoff-cli-smon-fields, 10-31)
- `sig = 'ts1:' + sha256(target에서 모든 공백과 '│' 제거).hex 앞 16자`. 줄바꿈과 무관함. 명세는 smon-core `liveState.ts` 주석, 구현은 `targetSig()` export.
- 화면 fingerprint(blockedSig)는 smon이 다시 계산할 수 없어서 쓰지 않음. 화면 fingerprint는 messenger 내부의 창 고정(§1.3)에만 씀.
- messenger 쪽 계산: 화면 `parseDialog().command`를 `normalizeCommand`(§1.2와 같은 함수)에 넣고 같은 식을 적용함. 접두어 `ts1:`가 다르면(새 버전) 불일치로 처리함 (fail-closed).
- **구현 권장: 식 복제 + 공유 테스트 벡터 계약 테스트** (smon-core import 안 함)
  - 이유: 식이 3줄로 작음. messenger가 smon-core(무거운 정책 패키지, beta)에 의존하면 의존 방향이 거꾸로 되고 cli 릴리스가 smon beta에 묶임(§6 문제가 더 커짐). 접두어 `ts1:`가 버전 역할을 하므로 바뀌면 바로 드러남.
  - 위치: `@ist/messenger-status`에 `normalizeCommand` / `commandSig`를 둠 (parseDialog 옆).
  - 계약: smon-core가 `test/vectors/targetSig.v1.json` (`[{target, sig}]`: 줄바꿈, '│' 테두리, 탭, 유니코드 따옴표, 빈 줄 포함)을 패키지 `files`에 넣어 배포함. messenger-status 테스트가 devDependency로 그 파일을 읽어 모두 일치하는지 확인함. smon 쪽도 같은 파일로 자체 테스트함.
- **S1** (`commandPartial`)이 여기서 필수가 됨. partial이면 sig를 계산하지 않음 (§2.1).

**R3 해소 이력 = audit**
- 지금은 창이 닫히면 `escalation`이 null로 사라짐. 그래서 live는 현재 상태만 담음.
- 이력은 smon이 `~/.ist/smon/audit/*.jsonl`에 action `closed-externally` (reason `answered-externally`|`answered-by-smon`, id, sig, T1~T2)로 남김.
- messenger는 이 파일을 읽지 않음 (게이트는 live만 봄). 대신 event log에 `gate`, `dialogFp`, `escalationId`, `identity`를 남김. smon이 이것을 audit `answered-externally`와 맞춰 "누가 눌렀나"와 "짝 없는 닫힘(우회 의심)"을 판정함.

**R4 승인자 목록 = istate global durable `approval-approvers`**
- `{ approvers: ['foreman-1'], stableAllow: [...] }`. smon과 messenger가 같이 읽음 (smon config에 두지 않음).
- messenger가 `approvers`만 씀. `stableAllow`의 의미(smon 쪽 자동 허용 목록으로 추정)는 smon 문서를 따름.
- 키를 읽지 못함(없음/파싱 실패) + escalated 창: fail-closed (smon 자신만 통과).
- **오너 결정 필요** (Q4).

**R5 heartbeat = live 파일의 `lastUpdated`** (별도 파일 없음)

**R6** smon 식별: smon이 imessenger를 부르는 프로세스 경로(설치 realpath) 또는 tmux 세션 이름 규칙(`smon-mgr*`)을 제공. 이를 messenger 게이트 설정에 등록함.

**R7** (선택, Q6) `--grant` nonce: escalation에 `grant` 해시(nonce 원문이 아니라 sha256)를 additive로 넣고, ESCALATE 메시지로는 원문을 승인자에게만 보냄. 한 번 쓰면 무효 처리는 messenger event log + smon audit에서 판정함.

**R8** smon Bash 분류에 `tmux send-keys|send-key|paste-buffer|load-buffer … -t` 추가 (deny).

status(@ist/messenger-status)에 대한 요구:
- **S1** `DialogInfo.commandPartial: boolean` (프레임 위쪽이 잘렸는지)
- **S2** 0.5.0 stable 배포

---

## 6. 릴리스 제약 (결론만)

- 지금 main은 빌드되지 않음: send-retry `^0.5.0` stable이 없음 → install ETARGET. `cli.ts:13`에 `submitIfBox`가 없어 TS2305.
- 안: **A** main에서 0.8.0-beta.0 (deps를 beta로 바꿈, push 게이트 필요) / **B** hotfix/0.7.3 위에서 0.7.4-beta.0 (0e8257e 백포트 + 게이트) / **C** send-retry, status stable을 먼저 냄.
- 권장: 급하면 B, 아니면 A+C. comp-mgr에 올리는 일은 msg-mgr가 함.

---

## 7. 오너/매니저 결정 필요 (최종)

- **Q1** live가 stale이거나 없을 때(smon이 꺼짐) command 창을 fail-closed로 할지 (승인자와 smon만 통과)
- **Q2** verdict=`deny` 창을 승인자(foreman-1)가 key로 승인할 수 있는지, `uncertain`만 가능하고 deny는 오너 전용인지
- **Q3** 보안 경계(uid/tmux 소켓 분리)를 범위에 넣을지. 넣지 않으면 "실수 방지 + 감사"로 명시
- **Q4** istate global durable `approval-approvers` 키 신설과 내용(`approvers:['foreman-1']`, `stableAllow`) 확정
- **Q5** 승인자 호출에 `--expect-command` 필수화 (권장 Yes)
- **Q6** smon 2차 제안 `key --grant <nonce>` 채택 여부 (권장: 1차 pane 판정 + `--expect-command`로 시작하고, nonce는 smon 준비가 되는 대로 추가 조건으로 붙임)
- **Q7** ~~sig 기준~~ → **확정됨**: 명령 지문 `ts1:`(§5 R2). 남은 것은 구현 방식뿐 (권장: 식 복제 + 공유 벡터 계약 테스트. smon-mgr 동의 필요)
- **Q8** 릴리스 경로 A/B/C


## 8. 테스트 계획 (구현 시)
- 단위: 지문 정규화(줄바꿈이 토큰을 자르는 경우, 대소문자, partial), planExpect와 T2 AND 판정, `--force`가 게이트를 건너뛰지 못함, identity 결정(pane 조상/daemon/unknown), 상태 파싱 실패 시 fail-closed
- TUI (dialogRace.tui.test.ts 확장): `Down` 뒤 창 교체 → Enter 미전송(exit 7 changed). 같은 옵션 "Yes"인 다른 명령 창 → `--expect-command` 불일치(exit 8)
- 게이트: 가짜 상태 JSON + 세션 이름 매핑 → 비승인자 exit 10, 승인자 통과, Escape 단독 통과
