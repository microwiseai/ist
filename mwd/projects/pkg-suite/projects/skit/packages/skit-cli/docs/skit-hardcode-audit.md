# skit-cli owner-specific 하드코딩 완결성 감사

> 상태: **감사 (read-only)** · 코드 변경 없음.
> 범위: `packages/skit-cli/src` 전수 grep (테스트 제외). 이미 처리한 registry/proxy/host/group 외 ALL 축.
> 분류: **(A) 정당**(패키지명·문서예시·npmjs/universal 상수) · **(B) 이미 injectable**(override 경로 존재) · **(C) ★남은 하드코딩**(file:line + 왜 문제 + 제안).

---

## 결론: 런타임 영향 **C = 2건 (둘 다 low-severity)** + 경계 1건

일반성의 **주축(proxy URL, gitlab host, group)은 모두 injectable로 완결**. 남은 건 **scope carve-out 2종**(owner 조직 scope가 코드에 baked)뿐이며, 둘 다 **설치 breakage가 아니라 "owner 기본값 잔존"** 수준(영향 낮음). 치명적 하드코딩(호스트/프록시/그룹/라이선스 URL/이메일/토큰경로)은 없음.

---

## C. ★ 남은 하드코딩 (후속 후보)

### C1. `LEGACY_ROUTING_SCOPES` — owner 조직 scope가 proxy-routing에 baked
- **위치**: `src/lib.ts:267-272` (`['@ist','@mwd-tools','@mwd-deps','@glpkg','@microwiseai']`), 소비 `src/lib.ts:1025` (`deriveProxyRoutingScopes` → 익명 proxy `.npmrc` scope 선등록).
- **왜 문제**: 제3자 설치 시에도 **owner 5개 scope가 항상** proxy 라우팅 세트에 주입됨. `SKIT_REGISTRY_MAPPING` env / manifest `registry`로 **추가**는 되지만 owner 세트를 **제거/대체 불가**.
- **영향**: **낮음** — 제3자 scope는 자기 manifest/env로 해결되고, owner scope는 여분 `.npmrc` 라인(무해 noise)일 뿐 breakage 아님. 코드 주석도 "temporary safety net, kit registry 마이그레이션 후 제거 예정"으로 명시.
- **제안**: `SKIT_ROUTING_SCOPES` env/config로 완전 구동화하고 owner 기본값은 점진 축소(kit들의 `manifest.registry` 선언 완료에 게이트). P1/P2 체인과 동일 패턴.

### C2. `NPMJS_NATIVE_SCOPES = ['@glpkg']` — npmjs-native scope carve-out 비주입
- **위치**: `src/lib.ts:285` (정의), 소비 `src/lib.ts:289`(`isNpmjsNativeScope`), `resolve-from.ts:61`, `src/lib.ts:1117`(proxy 배치에서 npmjs로 우회).
- **왜 문제**: `@glpkg`를 "소스 무관 npmjs 강제" scope로 **코드에 고정**. 제3자가 자기 **npmjs-native scope**(예: 공개 npmjs에 올린 자기 CLI scope)를 선언할 수단 없음.
- **영향**: **낮음** — `@glpkg`는 실제 공개 npmjs 패키지(glpkg)라 보편적으로 타당. 제3자가 proxy-source로 선언한 npmjs-native scope가 401나는 드문 경우에만 문제.
- **제안**: `SKIT_NPMJS_SCOPES` env(CSV)로 확장/override 허용, `@glpkg` 기본 유지.

---

## 경계(Borderline) — (B)로 분류하나 명시

### B-note. `REGISTRY_PROXY_URL` 기본값이 owner 개인 worker
- **위치**: `src/lib.ts:23` `'https://registry-proxy.sisung-kim1.workers.dev'`.
- **분류**: **(B) 이미 injectable** — P1 체인의 **최후 폴백**일 뿐(`IST_REGISTRY_URL` → `SKIT_REGISTRY` → `~/.config/skit/config.json` → 이 상수). 설치자가 언제든 override.
- **잔존 성격**: 폴백 "기본값 자체"가 owner 개인 Cloudflare worker(sisung-kim1). 무설정 제3자는 이 worker로 감. 중립 빌드를 원하면 기본을 비우고 config 필수화할 수 있으나 → zero-config microwiseai 흐름이 깨짐. **현 구조(owner-default + 완전 override)가 합리적 타협.** 후속 여지로만 기록.

---

## A. 정당 (조치 불요)

- **패키지 의존성명**: `@microwiseai/distkit(-schema)`, `@glpkg/cli` import (`lib.ts:48-49`, `distkit/*.ts`, `kit-executor.ts`) — 실제 패키지명.
- **universal 상수**: `DEFAULT_GITLAB_HOST='gitlab.com'`(`lib.ts:115`) — 공개 GitLab 기본, `IST_GITLAB_HOST`로 override(P2). `NPMJS_REGISTRY='https://registry.npmjs.org/'` — 정규 npmjs.
- **표준 토큰 경로**: `~/.config/glpkg/token`, `~/.config/gitlab-config/token`, `GITLAB_TOKEN` (`kit-executor.ts:77`) — glpkg 표준 위치, owner-specific 아님. (단 `lib.ts:1347` docstring "Uses GitLab token from ~/.config/gitlab-config"는 **stale 주석** — 실제론 resolveAmbientGitlabToken 체인. 문서 오류일 뿐 런타임 무관.)
- **문서/예시**: `temp-npmrc.ts:30-33`(@ist/@glpkg 예시), `types/skit.ts:181-194`(microwiseai/@ist 예시), `browse.ts`/`index.ts`(`microwiseai --scope @ist` 사용 예), `lib.ts` 주석의 microwiseai/110834981(제거됨 명시) — 전부 주석·예시.
- **config 경로**: `~/.config/skit/config.json` (XDG) — 도구 표준, owner 무관.
- **package.json 메타**: `author: Microature`, `repository: gitlab.com/microwiseai/...`, `glpkg.group: microwiseai` — 퍼블리셔 메타데이터(정당). src 아님.
- **라이선스/텔레메트리/스토어/벤더 URL**: skit src에 **없음**(license-mgr/license-api는 개념어 주석뿐, URL 하드코딩 0). 이메일 하드코딩 0.

---

## 축별 요약

| 축 | 결과 |
|---|---|
| sisung/workers.dev 개인 proxy | B (P1 체인 폴백, 1곳) |
| microwiseai | 전부 A (패키지명·예시·주석·메타) |
| gitlab.com | A (universal 기본, P2 override) |
| 특정 project id / 110834981 | 없음 (제거됨, 주석 1곳만) |
| scope carve-out | **C1(LEGACY_ROUTING_SCOPES), C2(NPMJS_NATIVE_SCOPES)** |
| license/telemetry/store/vendor URL | 없음 (A) |
| 이메일 / 토큰경로 / 홈경로 | A (표준 위치) |

---

## 후속 목록 (우선순위)

1. **C1** `LEGACY_ROUTING_SCOPES` → env/config 구동화 + owner 기본 점진 제거 (영향 낮음, kit registry 마이그레이션 게이트). — 중
2. **C2** `NPMJS_NATIVE_SCOPES` → `SKIT_NPMJS_SCOPES` override. — 소
3. **B-note** `REGISTRY_PROXY_URL` 기본값 중립화 검토(옵션). — 소/선택
4. (정리) `lib.ts:1347` stale docstring 수정(문서). — 소

> **일반화 완결도**: 주축(proxy/host/group) **완결**. 남은 C는 scope-routing carve-out 2종(low-severity, 설치 breakage 아님). "완전 일반화"를 원하면 C1/C2까지, 실용적으로는 현 상태로 제3자 배포·설치·browse가 env/config만으로 동작 가능.

본 문서는 감사 결과이며 코드 변경 대상이 아니다.
