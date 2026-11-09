# Fixture: idle-bg-shell (false-active 엣지케이스)

출처: 라이브 `ist--dash-room-mgr` (claude) 캡처, 2026-05-31.
상태(ground truth): **IDLE** — 입력 프롬프트 `❯ 진행상황 체크해봐` 가 ready,
단지 **백그라운드 셸 1개**가 돌고 있음 (`1 shell still running` + `· Galloping… (50s)`).

## 실제 production 동작 (검증됨)
server는 `detector.detect(plainContent, ansiContent, rawLogTail)`로 둘 다 넘긴다(SessionManager:809).
그 형태로 호출 시:

    detect(idle-bg-shell.txt, idle-bg-shell.ansi.txt) → primary = "active"   ← FALSE POSITIVE
    reason: "active indicator at line 3"   (line 3 = "in the background (↓ to manage)")
    needsAnsiAnalysis(plain) = true

→ ANSI를 넘겨도 결과는 active. **이 idle 세션이 production에서 active로 오감지된다(확정).**

## 근본 원인
ClaudeDetector가 **백그라운드 셸 스피너/마커**
(`· Galloping…`, `⎿ Running…`, `in the background (↓ to manage)`, `N shell still running`)를
**에이전트 처리(active) 지표로 오인**한다. 입력 프롬프트가 ready(=idle)인데도 그게 무시됨.

## 해결 방향 (회귀 테스트 기준)
detect(plain, ansi) === **'idle'** 이어야 한다. 구분 신호:
1. **백그라운드 셸 컨텍스트 인식**: `N shell(s) still running` / `in the background (↓ to manage)` 가 있으면
   그 영역의 스피너는 agent-active로 카운트하지 않는다.
2. **입력 ready 우선**: ANSI의 입력 커서(reverse-video `\e[7m`)로 "입력 대기"가 확인되면 active를 덮어쓴다.
   (참 active일 땐 입력 프롬프트가 잠겨 editable 커서가 없음.)

관련: ISSUE-001(active 오감지), ISSUE-004 분류. 이 픽스처로 regression 고정.
