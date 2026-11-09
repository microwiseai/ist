# CLI screen hardcode inventory (sbot, 2026-10-23)

Read-only survey of regexes / string literals in `src/` that match a specific
CLI's on-screen chrome (phrases, glyphs, layout). Goal: separate what should
move to status-\* (window boundary / layout) from what should stay in smon
(command / target content interpretation).

## Scope

| In | Out |
|----|-----|
| Production readers under `src/` (esp. `bashHeader.ts`, `dialogTitle.ts`, `patterns.ts`, `approverScreen.ts`, `judge/request.ts`) | `src/__tests__/**` (fixtures only) |
| Claude Code–oriented built-in fallbacks | `safety.ts` / `bashDanger.ts` / `sensitivePath.ts` (command danger after extract — not screen readers) |
| | `strategies/decisionParser.ts` / `judge/answer.ts` (sbot wire `[SBOT_*]`, not CLI UI) |
| | `judge/principles.ts` (bot instructions that *mention* UI phrases; do not match a pane) |

**CLI coverage observed:** all hardcodes below are Claude Code–shaped (tool
headers `● Bash(…)`, `Esc to cancel`, `Bash command` titles, `⎿ Waiting…`,
input-box rules / `❯`, trust dialog copy). **No Codex / Gemini / Cursor
screen literals** were found in this package; non-Claude sessions are expected
to go through `registerPatternProvider(cliType, …)` adapters.

Markdown note: `|` inside regex cells is written as `¦` so the table stays valid.

## Layer legend

| Layer | Meaning |
|-------|---------|
| **A** | Window boundary / layout / prompt chrome → candidate for status-\* |
| **B** | Interpreting the *payload* inside the window (bash command, path, URL) → keep in smon |
| **애매** | Mixed A+B, unused, or unclear ownership |

---

## Table

| 파일:줄 | 리터럴/정규식 | 무엇을 읽는가 | 층 | 근거 |
|---------|---------------|---------------|----|------|
| `bashHeader.ts:92` | `/^●\s*Bash\(/` | 컬럼0 도구 헤더 `● Bash(` 시작 | A | 창/히스토리 위 도구줄 경계. 본문 추출은 이어지는 파서 |
| `bashHeader.ts:93` | `/^ {0,2}⎿\s*Waiting…/` | pending 결과줄 `⎿ Waiting…` | A | Claude 도구 트리 pending 크롬 |
| `bashHeader.ts:94` | `/^ {0,2}⎿/` | 임의 `⎿` 결과줄 (완료 판별) | A | 동일 트리 글리프; Waiting 아닌 완료 상태 |
| `bashHeader.ts:97` | `/^\s*Bash command(?:\s*[·•]\s*from the\s+.+?\s+agent)?(?:\s{2,}\d+ of \d+)?\s*$/i` | 다이얼로그 제목 `Bash command` (+서브에이전트·`N of M`) | A | 다이얼로그 타이틀/레이아웃 |
| `bashHeader.ts:98` | `/^\s*╌{10,}\s*$/` | 다이얼로그 안 점선 구분선 | A | 프레임/구분선 |
| `bashHeader.ts:99` | `/^\s*(This command requires approval¦Do you want to proceed\?)/` | 본문 끝 앵커 문구 | A | 다이얼로그 하단 경계 문구 |
| `bashHeader.ts:100` | `/^\s*Tip:/` | 본문 위 Tip 줄 | A | 부가 크롬 (명령 아님) |
| `bashHeader.ts:101` | `/^\s+│ ?/` | 명령 박스 `│` 거터 | A | 레이아웃 거터; 내용 조인은 별도 |
| `bashHeader.ts:102` | `'…'` (`ELLIPSIS`) | 헤더 명령 생략 마커 | 애매 | 표시 생략(A)이자 명령 완전성(B) 판정에 직결 |
| `bashHeader.ts:103` | `/^ {6}/` | 헤더 줄바꿈 연속 indent | A | wrap 레이아웃 |
| `bashHeader.ts:158` | `/^\s*⎿/` (inline) | 연속줄 중단용 `⎿` | A | 헤더 블록 경계 |
| `bashHeader.ts:255` | `/^\s*This command requires approval/` | end 앵커 우선순위 | A | 동일 end-marker 크롬 |
| `bashHeader.ts:266` | `/^\s*⎿/` · `/^─{10,}/` | 제목 탐색 중단 (헤더/실선) | A | 창 경계 |
| `bashHeader.ts:343` | `/^\s{2,}\S/` | 거터 없는 들여쓴 명령 한 줄 | B | 본문에서 **명령 문자열** 채취 |
| `dialogTitle.ts:51` | `/^\s*(Esc to cancel¦Do you want to )/` | 다이얼로그 하단 앵커 | A | 창 하단 경계 |
| `dialogTitle.ts:52` | `/^\s*─{20,}\s*$/` | 상단 실선 보더 | A | 창 상단 경계 |
| `dialogTitle.ts:53` | `/\s{2,}(\d+) of (\d+)\s*$/` | 병렬 권한 카운터 `1 of 2` | A | 타이틀 레이아웃 접미사 |
| `dialogTitle.ts:54` | `/^\s*╌{10,}\s*$/` | 점선 구분선 | A | 프레임 |
| `dialogTitle.ts:56` | `/\s*[·•]\s*from the\s+(.+?)\s+agent\s*$/i` | 서브에이전트 출처 접미사 | A | 타이틀 크롬 |
| `dialogTitle.ts:59` | `/^Bash command$/i` | 종류=bash | A | 다이얼로그 종류(레이아웃 타이틀) |
| `dialogTitle.ts:60` | `/^Read files?$/i` | 종류=read | A | 동일 |
| `dialogTitle.ts:61` | `/^Edit (file¦notebook)$/i` | 종류=edit | A | 동일 |
| `dialogTitle.ts:62` | `/^(Create¦Write¦Overwrite) file$/i` | 종류=write | A | 동일 |
| `dialogTitle.ts:63` | `/^Fetch$/i` | 종류=fetch | A | 동일 |
| `dialogTitle.ts:90` | `/❯¦^\s*\d+\.\s/` | 타이틀이 아닌 옵션줄 거부 | A | 메뉴 크롬 vs 타이틀 |
| `dialogTitle.ts:117` | `/^\s*url:\s*\S/` | Fetch 본문 `url:` 줄 | B | **URL 타깃** 추출 시작 |
| `dialogTitle.ts:122` | `/^\s*prompt:/` | URL wrap 중단 (`prompt:` 필드) | A | 본문 필드 경계 (내용은 안 씀) |
| `dialogTitle.ts:129` | `/^\s*Read\((.+)\)\s*$/` | 본문 `Read(path)` | B | **경로 타깃** |
| `dialogTitle.ts:135` | write: `/^\s*●\s*Write\((.+)\)\s*$/` ; edit: `/^\s*●\s*(?:Edit¦Update)\((.+)\)\s*$/` | 보더 직상단 도구 헤더 경로 | B | **경로 타깃** (종류는 이미 타이틀로 A) |
| `dialogTitle.ts:143` | `/[╭╮╰╯│─]/` | 박스 아트 줄 스킵 | A | 레이아웃 |
| `dialogTitle.ts:146` | `/Do you want to (?:make this edit to¦create¦overwrite)\s+(.+?)\?\s*$/` | confirm 줄에서 basename | B | **경로 타깃** (질문 문구는 A 성격이지만 캡처 목적이 B) |
| `patterns.ts:150` | `/●\s*(Write¦Edit¦Read)\(([^)]+)\)/i` | 도구 헤더+경로 | 애매 | 헤더 위치(A)와 경로 캡처(B) 동시 |
| `patterns.ts:151` | `/●?\s*Bash\(([^)]+)\)/i` | (레거시) Bash 헤더+명령 | 애매 | 동일; `extractBashHeader`가 주경로 |
| `patterns.ts:154` | `/Bash command\s*\n\s*\n?\s{2,}(.+?)(?:\n\s{2,}¦$)/` | 타이틀 아래 들여쓴 명령 | B | **명령 문자열** |
| `patterns.ts:156` | `/(?:Bash¦Shell)\s+(?:command¦script)?\s*\n\s*\n?\s{2,}(.+?)(?:\n¦$)/i` | 대안 Bash/Shell 블록 | B | **명령** (정의만 있고 현재 미사용) |
| `patterns.ts:157` | `/Edit file[:\s]+([^\n╌─]+)/i` | `Edit file` 뒤 경로 | B | **경로** |
| `patterns.ts:158` | `/Write file[:\s]+([^\n╌─]+)/i` | `Write file` 뒤 경로 | B | **경로** |
| `patterns.ts:159` | `/Do you want to make this edit to ([^\s?]+)\??/i` | edit confirm 경로 | B | **경로** |
| `patterns.ts:162` | `/Do you want to (?:create¦make¦write)\s+…(['"]?([^\s'"?]+)/` | create 질문+경로 | 애매 | 질문 크롬(A)+경로(B) |
| `patterns.ts:163` | `/Do you want to (?:edit¦modify¦change¦update)\s+…/` | edit 질문+경로 | 애매 | 동일 |
| `patterns.ts:164` | `/Do you want to (?:run¦execute¦allow)\s+(?:this\s+)?(?:command¦bash)?/i` | run 질문 존재 | A | 프롬프트 종류 신호; 명령은 `extractBashCommand` |
| `patterns.ts:167` | `/[Bb]race\s+expansion¦expansion\s+obfuscation¦shell\s+expansion\s+syntax/i` | Claude 경고 카피 | A | 화면 경고 문구(=프롬프트 종류) |
| `patterns.ts:168` | `/compound\s+command¦bare\s+repository\s+attack/i` | 동일 계열 경고 | A | 동일 |
| `patterns.ts:169` | `/outside\s+(?:the\s+)?(?:project¦workspace)¦external\s+(?:path¦directory)/i` | external-path 경고 | A | 동일 |
| `patterns.ts:170` | `/requires?\s+manual\s+approval/i` | manual approval 문구 | A | 동일 |
| `patterns.ts:178` | `/❯\s*\d*\.?\s*Yes/` | 메뉴 커서+Yes | A | 권한 메뉴 존재 |
| `patterns.ts:179` | `/Esc to cancel/` | 푸터 | A | 다이얼로그 푸터 |
| `patterns.ts:180` | `/\(y\/n\)¦\[y\/N\]¦\[Y\/n\]¦yes\/no¦Yes\/No/i` | y/n 프롬프트 | A | 바이너리 프롬프트 크롬 |
| `patterns.ts:181` | `/Allow\s+once¦Always\s+allow¦Don't\s+allow/i` | Allow 옵션 문구 | A | 옵션 크롬 (현재 `hasPermissionPrompt` 미사용) |
| `patterns.ts:415` | `/(?:from¦to¦access)\s+([\/~][^\s,]+)/i` | external-path 문장에서 경로 | B | **경로** 회수 |
| `patterns.ts:468-480` | skip: `Do you` / `❯` / `Yes`/`No`/`Allow`/`Don't`/`Esc to`/`Enter to` / `/^\d+\.\s/` | 들여쓴 줄이 메뉴/질문인지 걸러냄 | A | UI 문구 배제 목록 (명령 추출을 돕는 크롬 지식) |
| `patterns.ts:486` | `/```(?:bash¦sh)?\n(.+?)\n```/s` | 코드펜스 안 명령 | B | **명령** (마크다운 형태) |
| `patterns.ts:490` | `` /`([^`]+)`/ `` | 백틱 안 명령 | B | **명령** |
| `patterns.ts:506` | `/[’‘]/g` → `'` | 옵션 라벨 아포스트로피 정규화 | A | Claude 렌더 문자 (옵션 크롬) |
| `patterns.ts:509` | `/don't ask again¦do not ask again¦allow all¦allow access to¦and similar¦during this session¦remember/` | 옵션=approve-and-remember | A | 옵션 라벨 의미(키 선택); 명령 아님. 정책상 민감 → status-\* 이관 시 주의 |
| `patterns.ts:513` | `/^no\b¦^no,¦tell claude¦don't allow¦do not allow¦cancel¦\(esc\)¦reject/` | 옵션=deny | A | 옵션 라벨 |
| `patterns.ts:517` | `/^edit\b¦amend¦explain¦change (the )?prompt¦give feedback/` | 옵션=amend | A | 옵션 라벨 |
| `patterns.ts:521` | `/^yes\b¦^yes,¦^\s*yes$¦^allow once¦^proceed\b/` | 옵션=approve | A | 옵션 라벨 |
| `patterns.ts:541-542` | numbered option line with optional `❯` / `[x]` checkbox | 번호 메뉴 줄 파싱 | A | 메뉴 레이아웃 |
| `patterns.ts:574` | `/^[ \t]*│/` | 명령 박스 안 줄 제외 | A | 거터/박스 |
| `patterns.ts:577` | `/space to (?:toggle¦select)/i` | 멀티셀렉트 힌트 | A | 메뉴 어포던스 |
| `patterns.ts:611-616` | `(y/n)` / `[y/N]` / `[Y/n]` / `Esc to cancel` / `❯ … Yes` / `Do you want to` | `isWaitingForInput` fallback | A | 입력 대기 UI (6패턴 1행) |
| `approverScreen.ts:56` | trust-dialog phrases (`Do you trust the files…` / `Quick safety check` 등) | 폴더 trust 다이얼로그 | A | Claude trust UI |
| `approverScreen.ts:58` | `Enter to confirm · Esc to …` / `Esc to cancel · Tab to amend` / `Enter to select` / `Do you want to (proceed¦allow¦make)` | 열린 다이얼로그 푸터 | A | 다이얼로그 존재 |
| `approverScreen.ts:67` | `/^[─╭╰┌└]─{8,}[─╮╯┐┘]?$/` | 입력 박스 가로줄 | A | 입력창 경계 |
| `approverScreen.ts:68` | `/^[❯>]\s?/` | 프롬프트 마커 | A | 입력줄 크롬 |
| `approverScreen.ts:91` | `/^│\s?/` · `/\s?│$/` | 박스 옆선 제거 | A | 입력창 레이아웃 |
| `approverScreen.ts:109` | `/\[Pasted text/` | Claude bracketed-paste placeholder | A | 입력창 크롬 (`[SBOT_REQ]`/`[PERMISSION REQUEST]`는 sbot 마커 — CLI 항에서 제외, 같은 regex에 공존) |
| `judge/request.ts:15` | spinner/glyph class `⠋⠙…✻✽…·` | 스피너/장식 글리프 마스킹 | A | Claude UI redraw 노이즈 |
| `judge/request.ts:16-17` | clock `/ \d{1,2}:\d{2} /` · duration `/\d+(\.\d+)?s/` | 시계·duration 마스킹 | 애매 | CLI 전용 문구는 아님; 창 서명 안정화용 |

---

## Counts

| 층 | 건수 |
|----|------|
| **A** | 51 |
| **B** | 13 |
| **애매** | 6 |
| **합계** | 70 |

(Row = one inventory entry in the table above.)

## Notes for Manager

1. **이관 후보 핵심(A):** `detectDialogTitle` 앵커/보더/타이틀맵, `hasPermissionPrompt`/`isWaitingForInput` fallback, `parseClaudePromptOptions`+`classifyOptionLabel`, `approverScreen` trust/footer/input-box, `bashHeader`의 Waiting/구분선/타이틀/end-marker.
2. **smon 유지(B):** `extractBashHeader`의 명령 재조립(거터 join·헤더 paren 파서), dialog/patterns의 path·URL·command 캡처, `extractBashCommand`.
3. **애매 6건:** 생략부호 `…`; legacy `toolHeader`/`bashHeader`; `doYouWantCreate`/`doYouWantEdit`; `windowSignature` 시계 마스킹 — 이관 설계 시 명시적 결정 필요.
4. **Codex 등:** 이 패키지 하드코드 없음. status-\* / adapter provider 쪽이 SSOT가 되어야 함.
5. **미사용 리터럴:** `bashDescriptionBlock`, `allowOptions` — 여전히 Claude 화면 가정 문자열이 소스에 남아 있음.
