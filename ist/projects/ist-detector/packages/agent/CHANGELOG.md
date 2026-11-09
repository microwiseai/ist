# Changelog

이 파일은 `@ist/detector-agent`의 릴리스 노트를 기록한다.
형식은 [Keep a Changelog](https://keepachangelog.com/)를 느슨히 따르며, 버전은
[SemVer](https://semver.org/)를 따른다.

> 이 CHANGELOG는 v0.6.2부터 시작한다. 그 이전 버전(v0.1.x ~ v0.5.5)의 변경 내역은
> git 태그(`git tag -l`)와 `chore: release vX.Y.Z` 커밋 본문에서 확인할 수 있다.

---

## [0.11.1] — 2026-11-03

Token Push hotfix (patch). This release contains only this fix.

### Fixed

- **Token Push failed for every session with "No Claude token reader registered"**: token-stats-core
  2512bd9 (2026-05-28) removed the side-effect reader imports, so `pushSession()`'s reader registry
  was empty and every 15-minute push failed (dashboard Statistics had no data since 2026-08-16).
  `startTokenPushScheduler()` (called from `start()`) now calls `registerDefaultTokenReaders()` first.
  It is idempotent (token-stats-core guard). Regression test: `src/token-push-readers.test.ts`.

## [0.11.0] — 2026-10-25

이벤트 로그 코드를 별도 패키지 **`@ist/detector-events@0.1.0`**(pure leaf: 타입 + writer + reader)로
분리. 파일 경로·포맷(`v:1`)·기존 env 변수는 **변경 없음** — 코드 위치 이동 + 디스크 상한 추가.

### Changed

- `src/event-log.ts` 제거, `@ist/detector-events`에서 `EventLog` / `resolveHeartbeatSec` import.
  단위 테스트(`event-log.test.ts`, `event-log.repair-fail.test.ts`)는 새 패키지로 이동,
  wiring 통합 테스트(`event-log.integration.test.ts`)는 agent에 유지.

### Added

- **디스크 상한**: 일 파일 cap `IST_DETECTOR_EVENTS_MAX_DAY_MB`(기본 50) — 초과분 이벤트는
  다음 UTC 일자까지 drop(`seq` 결번, 일 1회 warn). 전체 cap `IST_DETECTOR_EVENTS_MAX_TOTAL_MB`
  (기본 1024) — 보존 정리 후 오래된 일자 파일부터 삭제(당일 파일은 삭제 안 함). `0` = 무제한.

### Fixed (새 패키지에서)

- 보존 정리가 당일 파일을 지우지 않도록 가드. warn 싱크 예외가 `emit()`을 깨지 않음.

---

## [0.10.0] — 2026-10-07

구조화 이벤트 로그(JSONL v1) 보강 — ist-stats가 jsonl 재생만으로 세션/run 종료 시각을
추정할 수 있도록 한다. 스키마 `v`는 **1 유지**(이벤트·필드 추가만).

### Added

- **`heartbeat` 이벤트**: `{v:1, ts, run, seq, event:"heartbeat", session:"", n}` —
  `n` = 현재 감시 중 세션 수. 기본 60초 주기, `IST_DETECTOR_HEARTBEAT_SEC`로 설정
  (`0`/음수 = 비활성, 잘못된 값 = 기본값). `seq`는 기존 카운터를 공유(연속·결번 없음).
  타이머는 unref되어 종료를 막지 않으며 `stop()`(daemon_stop) 시 정리된다.
  `daemon_stop`이 없는(crash/kill) run도 마지막 heartbeat로 종료 시각을 한 주기 이내로
  한정할 수 있다.

### Fixed

- **이벤트 로그 파일 끝 NUL 정리**: 일자 파일을 열 때(기동 시·UTC 일자 전환 시) 파일 끝의
  연속 NUL 바이트(crash/전원 손실 잔재)를 truncate로 제거하고, 마지막 바이트가 개행이
  아니면 개행을 추가한 뒤 append한다. 파일 중간은 건드리지 않는다. 실패해도 로깅은 계속
  (best-effort).

---

## [0.9.0] — 2026-10-05

서버 S4(agent 경로 유효 Bearer 필수)에 맞춘 **fail-closed 인증** 릴리스.
ist-stats replay용 **구조화 이벤트 로그(JSONL)** 도 포함한다.

### ⚠️ BREAKING

- **로그인 만료/무토큰이면 실행하지 않는다.** IST JWT는 발급 후 30일 고정·refresh
  없음. 시작 시 토큰이 없거나 만료면 즉시 종료(exit 78)하고
  `IST login expired — run 'detector-agent login', then restart` 류 메시지를 출력.
  `detector-agent start|restart`는 데몬을 띄우기 전에 터미널에서 같은 검사를 한다.
  - 실행 중 만료 경계 도달 시(60초 주기 감시 + 매 요청 검사) 송신을 멈추고 종료.
  - 만료 토큰을 헤더에서 빼고 무토큰으로 보내던 과도기 동작(3f2b643) 제거.
- **`--user` 플래그 / `USER_ID` 환경변수 override 제거.** 요청 body의 `userId`는
  항상 전송 토큰의 `payload.uid`(요청마다 재파생). `--user`는 경고 후 무시.
- 시작 시 `credentials.uid` ≠ 토큰 uid(잔존 `IST_SESSION_TOKEN` 등)면 종료.

### Added

- 서버 인증 응답 계약 처리(primary 서버만): `error`/`code` ∈
  {`auth_required`,`token_expired`,`token_invalid`} 또는 403 `uid_mismatch` → 즉시 종료;
  503 `auth_unavailable` → 종료하지 않고 backoff; 무코드 401은 연속 3회(2분 이상에
  걸쳐)일 때 종료; 그 외 403은 종료하지 않음. 미러 서버 응답으로는 종료하지 않음.
- 만료 3일 전 사전 경고(시작 시 + 실행 중 6시간당 1회). 만료 전 `detector-agent login`
  하면 재시작 없이 새 토큰이 반영된다.
- 인증 종료 시 singleton lock 해제(재로그인 후 바로 `start` 가능).
- 서버 PR-1(7f5e1fe) 계약 추가분:
  - register 409 `session_owned_by_other` → 종료하지 않고 **해당 세션만 30분간 skip**
    (등록·캡처 중단, 경고 로그). 이후 1회 재시도.
  - capture 404(우리 계정 소유가 아닌 세션) → 세션을 미등록으로 표시하고 캡처를
    세션 단위 지수 backoff(2s…5분). 성공 시 리셋. 전속 재송신/재등록 루프 없음.
  - unregister 404 → 완료로 간주(재시도 큐·persist 파일에 남기지 않음).
  - 503 `auth_unavailable`의 `Retry-After` 헤더를 register backoff에 반영(최대 10분).
  - 401 body `loginCommand`를 종료 메시지에 사용(평문 명령만 허용, 아니면 기본 문구).
- **구조화 이벤트 로그(JSONL).** 세션 상태 전이를 타임스탬프 포함 append-only로
  `~/.ist/logs/detector-events/YYYY-MM-DD.jsonl`(UTC 일자별)에 프로세스가 직접 기록
  (stdout 리다이렉션 비의존). 스키마 v1: `v,ts,run,seq,event,session,from?,to?,cliType?,profile?,pid?,reason?`.
  이벤트: `daemon_start` / `snapshot`(기동 후 첫 스캔의 재시드 집합) / `session_new` /
  `status`(원 상태값 그대로) / `session_ended`(`reason`: `tmux_gone`|`unmonitored`) / `daemon_stop`(best-effort).
  `run`은 프로세스마다 유일(시작시각+pid+랜덤) — 소비자는 `run` 변경으로 경계 판단.
  보존: 기동 시 + 하루 1회, 100일(`IST_DETECTOR_EVENTS_RETENTION_DAYS`) 초과 파일 삭제.
  쓰기 실패는 1회 warn 후 무시. 자세한 포맷은 README "Detector event log".
- 기존 `[Multi-Agent] …` 텍스트 로그 형식은 **변경 없음**(ist-stats 0.6.0 수집기 호환).

---

## [0.8.0] — unreleased (dev builds only)

> 정식 0.8.0은 출시되지 않았고 dev 빌드(`0.8.0-dev.*`)로만 배포됐다. 아래는 `v0.7.1`
> 이후 `package.json` 버전이 0.8.0이던 구간(2c1e1a0 … 1313c82)의 변경이며, 모두 0.9.0에 포함된다.
> (0.6.4 ~ 0.7.1 내역은 git 태그/커밋 참조.)

### ⚠️ BREAKING

- **register payload에서 `tdaRole` 제거, `sessionRole`만 전송**(aa60eda). `profileInherits`도
  더 이상 보내지 않으며 `getProfileInherits` 제거. 역할 판정은 `@ist/session-classifier`
  0.2.0으로 일원화 — 프로필 이름만으로의 fallback 없음(83910b4). 직전 단계에서
  carrier 이름을 `tdaRole`→`sessionRole`로 바꾸며 하위호환 fallback을 두었다(ec2aca6).

### Added

- register 시 `agentVersion`(이 패키지 버전)과 `snapshotVersion`/`snapshotName`
  (`~/.config/ist-snapshot/current.json`, override `IST_SNAPSHOT_CURRENT_FILE`) 보고(c75be55).
  모두 optional·fail-soft — 서버/대시보드의 N / N-1 / dev 업데이트 안내용.
- `login` / `whoami` / `status`가 토큰 만료를 인지(8d632ef): 만료·손상·없는 토큰이면
  `login`이 실제 재인증(`--force`는 항상), `whoami`/`status`에 만료 시각·잔여 시간 표시
  (`whoami`는 만료/손상 시 exit 1). 데몬은 만료 3일 이내일 때 시작 시 + 6시간마다 경고.

### Changed

- tmux 접근을 `@ist/terminal-backend`로 이관(2c1e1a0) — capture/list/hasSession을 backend에
  위임, tmux 명령 문자열은 golden 테스트로 바이트 동일성 고정. 의존성은 `^0.2.0`
  (published, 260385b).
- `@ist/session-classifier` `^0.1.0` → 0.2.0 dev 빌드, lockfile 재생성(83910b4, f57e02d).

### Fixed

- **세션 스캔 단일 실행(single-flight) 직렬화**(d4afa2b). 1초 주기 스캔이 겹치면 같은
  세션이 중복 생성되고 이전 객체의 fs.watch/poll 타이머가 남아 CPU가 폭증하던 문제
  (사고 2026-09-30: tmux 27개에 "New session" 167줄, CPU 59%→130%). 겹친 호출은 진행 중
  스캔을 공유하고 최대 1회 후속 패스로 합쳐짐. stop() 이후 진행 중 스캔은 세션을 추가하지
  않으며, 고아 poller/watcher는 스스로 정리.
- **빈 pane이면 capture POST 생략**(1313c82). 막 시작했거나 이미 종료된 세션의
  `tailContent === ''`가 서버에서 HTTP 400(`data.tailContent required`)을 내던 문제.
  다음 tick에 재시도.

---

## [0.6.3] — 2026-08-06

실행 기본 모드를 `hybrid`에서 `hosted`로 전환한 릴리스. 이제 아무 플래그 없이
`detector-agent`를 실행하면 캡처가 **원격 detection 서버**로 전송된다.

### Changed

- **실행 디폴트 모드 `hybrid` → `hosted` 변경.** 플래그/환경변수 신호가 없을 때의
  기본 실행 모드가 `hosted`가 되어, 캡처를 로컬 loopback 모니터가 아닌 **원격
  detection 서버로 전송**한다. 대시보드도 hosted(도메인)이며 **로그인 필요**.
  - 3-mode(`hybrid | local | hosted`) 구조 자체는 그대로 유지되며 기본값만 바뀐다.
  - _Default run mode changed from `hybrid` to `hosted`: captures now route to the
    remote detection server (not the local loopback monitor); login required._

### ⚠️ BREAKING (제한적 / limited)

- 이전에 **플래그 없이** `detector-agent`를 실행하던 경우 0.6.2까지는 `hybrid`
  (로컬 캡처)로 동작했으나, 0.6.3부터는 `hosted`(원격 캡처)로 동작한다.
  - _Plain `detector-agent` (no flags) now runs `hosted` (remote capture) instead
    of `hybrid` (local capture)._

### Migration (마이그레이션)

- **이전의 로컬 캡처 동작을 유지**하려면 `--mode hybrid`(또는 `IST_MODE=local`로
  local 캡처)를 명시하라.
  - `--mode hybrid` → 로컬 캡처 + hosted 대시보드 (로그인 required, 종전 기본과 동일)
  - `IST_MODE=local` / `--mode local` / `--local` → 로컬 캡처 + **로컬 대시보드**
    (로그인 optional)
  - _To keep the previous local behavior use `--mode hybrid` (or `IST_MODE=local`).
    For the fully local stack with a **local dashboard**, use `--mode local`._
- **이미 로그인된 사용자**는 대부분 영향 없이 hosted로 자연스럽게 전환된다.

---

## [0.6.2] — 2026-08-01

selfhost 0.6.x(hibernation flapping) + 3-mode/login 확장 + cli-auth + tdaRole을
통합한 정식 릴리스.

### Changed

- **로그인 게이트 기준 변경 (capture-server → 실행 mode).** 로그인 필요 여부를
  이제 "capture 서버가 loopback인가"가 아니라 **실행 모드(대시보드/auth 타겟)**
  기준으로 판정한다.
  - `hybrid`(기본), `hosted` → 로그인 **required**
  - `local` → 로그인 **optional**
  - _Login gating now keys on the run **mode** (dashboard/auth target), not on
    whether the capture server is loopback._

### ⚠️ BREAKING (제한적 / limited)

- 0.6.1의 **암묵적 규칙 "모든 capture 타겟이 loopback이면 자동 login-optional"이
  제거**되었다. 이제 login-optional은 **`--mode local` / `--local` / `IST_MODE=local`
  을 명시**해야만 적용된다.
  - _The implicit 0.6.1 rule "all-loopback capture targets ⇒ auto login-optional"
    is removed. login-optional now requires an explicit `--mode local` /
    `--local` / `IST_MODE=local`._
  - 잘못된 `--mode` 값, 그리고 `--mode <non-local>` + `--local` 모순 조합은
    `exit(2)`로 거부된다.

### Migration (마이그레이션)

- 0.6.1에서 **`--local` 없이** loopback 엔드포인트로 **미로그인** 실행하던 경우,
  0.6.2에서는 기본 `hybrid` 모드로 해석되어 로그인이 강제되므로 시작 시
  `exit(1)`이 발생한다. → 실행에 **`--mode local`(또는 `--local`)을 추가**하라.
  - _If you ran plain `detector-agent` against a loopback endpoint **without
    `--local`** and **without logging in**, add `--mode local` (or `--local`)._
- **이미 로그인된 사용자는 영향 없음** (모든 모드에서 정상 동작).
  - _Already-logged-in users are unaffected._

### Added

- **cli-auth 내장:** `detector-agent login` / `logout` / `whoami` 서브커맨드.
  `@microwiseai/cli-auth`를 동적 import로 위임하며, 미설치 시 graceful 안내로
  degrade한다.
- **3-mode 실행 모델:** `--mode hybrid|local|hosted` (기본 `hybrid`).
  `--local`은 `--mode local`의 별칭, `IST_MODE=local` 환경변수 경로 지원.
- **selfhost hibernation flapping 통합:** 스피너/경과시간/토큰/OSC 애니메이션을
  변경으로 오인하지 않도록 `normalizeForCompare` 마스킹, register de-dup(멱등 가드 +
  in-flight collapse + 실패 백오프), 파일 변경 시 heartbeat 타이머 re-arm.
- **tdaRole 스탬핑:** register payload에 leaf 프로필에서 해석한 `tdaRole`을 실어
  대시보드 분류기에 전달(fail-soft: 미해석 시 필드 생략 → 레거시 fallback).
- **만료 JWT drop:** 만료된 IST 세션 JWT는 `Authorization` 헤더에서 제외
  (dual-accept 전환기 통과).

[0.6.2]: https://gitlab.com/microwiseai/ist.detector.agent/-/tags/v0.6.2
