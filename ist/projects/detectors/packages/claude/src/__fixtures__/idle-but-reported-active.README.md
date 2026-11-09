# Fixture: idle-but-reported-active (= idle-bg-shell와 동일 버그, 100줄 캡처판)

출처: 라이브 `ist--dash-room-mgr` (claude), 2026-05-31. **agent와 동일하게 `capture-pane -e -S -100` + ANSI strip.**

## ★ 교훈: 캡처 WINDOW에 따라 결과가 갈린다
- 보이는 화면(26줄)만 캡처 → `⎿ Running…` 마커가 스크롤백으로 사라짐 → detect=**idle** (오해)
- agent가 실제로 보내는 100줄 캡처 → 스크롤백에 `⎿ Running… / in the background / 1 shell still running` 잔존 → detect=**active**

ground truth: 사용자 입력은 idle처럼 보이나, **백그라운드 셸이 실제로 계속 실행 중**(`1 shell still running`, 1m45s+).

## 판정
- `detect(stripped100, ansi100)` === **'active'** (reason: active indicator, `⎿ Running…` = isToolRunning)
- → **idle-bg-shell와 동일 root cause** (백그라운드 셸 `⎿ Running…`을 active로 오인). 별개의 stale 버그 아님.

## 부수 사실 (정상 작동 확인됨)
- agent `ACTIVE_RESEND_INTERVAL_MS=2000`(2초 강제 재전송)은 **정상**. stale 아님 — 매 재전송마다 잔존 마커를 active로 (현 로직상) 재판정할 뿐.
- 즉 fix는 PoC(background-shell 인지)로 해결되며, 이 케이스도 같이 잡힌다.

## 회귀 기준
PoC refine 적용 후: detect(idle-but-reported-active) === 'idle'.
