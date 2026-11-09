# active vs idle-bg-shell 정밀 비교 (2026-05-31)

캡처: active-thinking.txt = 워커(detector-mgr-robust)가 실제 thinking 중 / idle-bg-shell.txt = dash-room-mgr idle+백그라운드셸

## 패턴 fire 비교 (ClaudePatterns)
| | isThinking | isToolRunning | 실제 상태 |
|---|---|---|---|
| active-thinking | true (`✽ Ebbing… thinking`) | false | **active** (정답) |
| idle-bg-shell | **true** (`· Galloping…`) | **true** (`⎿ Running…`) | **idle** ← false-positive |

## 신뢰 못 하는 신호 (실측으로 기각)
- `⎿ Running…`(isToolRunning): backgrounded여도 잡힘 → active 근거로 부적합
- `· <Word>…`(isThinking): 백그라운드 셸 스피너도 동일 형태 → 단독으론 부적합
- `esc to interrupt` 푸터: active(f3)·idle(f10) **둘 다** 존재 → 무효
- ANSI 캡처: 앵커 깨짐 우연 → 무효

## 신뢰할 만한 구분 신호 (idle-bg-shell에만, active엔 없음)
1. `in the background (↓ to manage)` — `⎿ Running…` 바로 아래/옆
2. `N shell(s) still running` (예: `✻ Cooked for 55s · 1 shell still running`)
3. 푸터가 `N shell · ← for agents · ↓ to manage` (정상 푸터 대체)

→ **fix: 위 백그라운드-셸 컨텍스트가 있으면 그에 속한 `⎿ Running…`/스피너를 active로 카운트하지 않는다.**
   특히 `⎿ Running…`이 `in the background`을 동반하면 backgrounded tool = not active.
   회귀: detect(idle-bg-shell) === 'idle' AND detect(active-thinking) === 'active'.
