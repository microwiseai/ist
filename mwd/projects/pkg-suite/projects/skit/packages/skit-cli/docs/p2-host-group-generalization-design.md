# P2 설계 — GitLab host / group 일반화 (self-hosted 해금 + group 폴백 강등)

> 상태: **T1 구현됨 (skit-side) / T2 대기 (glpkg)** — 브랜치 `feat/p2-host-group-t1`, 커밋 전 리뷰 대기.
> 목표: gitlab **host**(#4)와 **group**(#5)을 설치자/작성자가 주입 가능하게 해서 (a) self-hosted GitLab 설치 해금, (b) glpkg bundled-scope-map(microwiseai) 폴백을 최후로 강등.
> 철학: P1(proxy)과 동일한 레이어드 precedence. host=설치자 축, group=작성자 축.
> 연관: `docs/p1-registry-generalization-design.md`, `docs/cross-tool-generality-analysis.md`.
>
> **★ T1 결과 (구현됨, skit-only):** 해석 체인 `getGitlabHost()`(env>config>gitlab.com, 스킴 strip+경고) / `getGitlabGroup(registry?,scope?)`(manifest>env>config>undefined) + config 스키마 `gitlabHost`/`gitlabGroup` + 다운로드 경로 inert 배선. **검증된 pure resolver**지만, kit 다운로드에는 **아직 무효(INERT)** — H-b(커스텀 ConfigManager)는 `@glpkg/cli`가 `ConfigManager`/`createConfigManager`를 **export하지 않아 불가**하고, `resolveGenericTarget`은 host/group override를 받지 않음. ∴ T1에서 end-to-end로 바뀌는 것은 **없음**(하위호환 유지). 실제 활성화는 **T2(glpkg)** 필요.

---

## 0. 핵심 발견: host/group은 glpkg ConfigManager의 scope-mapping 단위로 묶여 있다

skit의 gitlab-direct 다운로드 경로(`src/lib.ts:795-801`):
```
resolveTarget({scope,name,version}, token)   ← glpkg resolveGenericTarget (Phase A)
buildKitDirective('gitlab', undefined, opts.group)  ← directive엔 host 없음
execFetch(directive, target, {outputDir}, authPort) ← host = target.host ?? hostFromEndpoint(endpoint)
```

glpkg `resolveGenericTarget(pkg, token, configManager)` (`packages/cli/src/executor/resolve-generic-target.ts:74`):
- `configManager.getScopeMapping(scope)` → `ScopeMapping { group:string(name), groupId:number, gitlabHost:string, registryUrl }` (`packages/config/src/types/scope-mapping.ts:7-14`).
- 매핑 없으면 **throw "No scope mapping found for @x. Run: glpkg config scope set…"** (`resolve-generic-target.ts:81`).
- `createDownloader(scopeMapping.gitlabHost, token).findPackageInGroup(scopeMapping.groupId, …)` — **숫자 groupId로** GitLab API 조회 → `registryEndpoint`/`host`/`projectId` 산출.

`execFetchGeneric`는 **`host: target.host ?? hostFromEndpoint(endpoint)`** (`exec-fetch-generic.ts:~190`), endpoint는 `target.registryEndpoint`에서 **선택만**(재생성 안 함). `hostFromEndpoint` 기본 `gitlab.com`(`:94,98`).

**결론 3가지:**
1. host·group은 **scope-mapping 한 단위**로 묶여 glpkg ConfigManager가 쥔다. skit은 `configManager`(3번째 인자)를 주입할 수 있으나(현재는 생략→`createConfigManager()` 기본), scope-mapping은 **숫자 groupId를 요구**한다.
2. skit이 가진 건 manifest `registry[scope].group`의 **이름**뿐 → **name→id 해석이 필요**. glpkg `findPackageInGroup`은 숫자 id를 받는다. ∴ group 축은 **순수 skit-only로 안 끝난다**.
3. `glpkg config scope:set`은 **deprecated**("going away", `packages/cli/src/commands/config.ts:101-105`) → 영속 glpkg 스코프 config를 브리지로 쓰는 접근은 사장 경로.

---

## 1. host 축 (#4) — 설치자 환경 axis

### 체인 (P1과 동형)
1. `IST_GITLAB_HOST` env — 설치자, cross-tool 공통. 최우선.
2. skit config `gitlabHost` 필드 (`~/.config/skit/config.json`).
3. built-in `gitlab.com` — 최후 폴백.

### skit→glpkg 주입 경로 (세 옵션)
- **(H-a) target.host 후처리 오버라이드 (부분적, skit-only):** `resolveTarget(...)` 결과의 `target.host`를 체인 결과로 덮어쓰고 execFetch 호출. execFetch가 `target.host` 우선이므로 **다운로더/인증 host**는 바뀜. **그러나** `target.registryEndpoint`는 Phase-A가 옛 host/groupId로 만든 URL이라 **endpoint와 host 불일치** → 자기호스트 URL이 안 됨. ∴ registryEndpoint도 재생성해야 하고, 그건 groupId+host 필요(→ H-b/H-c).
- **(H-b) 커스텀 ConfigManager 주입 (skit-only, groupId 있으면):** `resolveGenericTarget(pkg, token, cfgMgr)`에 skit이 만든 cfgMgr 전달 — `getScopeMapping`이 `{gitlabHost: 체인결과, groupId, group}`를 반환. host는 해결되나 **groupId를 알아야** 함(§2와 동일 제약).
- **(H-c) glpkg 변경 (권장, 근본):** `GenericTargetSpec`/`resolveGenericTarget`에 optional `host` 추가 → Phase-A가 그 host로 discovery. skit은 체인 결과를 넘기기만. endpoint/host 일관 보장.

### 소비지점 (host가 흘러야 하는 곳)
- skit: `src/distkit/kit-executor.ts:48` `buildKitDirective`(현재 host 파라미터 無), `src/lib.ts:795` `resolveTarget` 호출, `src/lib.ts:800` `execFetch` 호출.
- glpkg: `resolve-generic-target.ts:74`(scopeMapping.gitlabHost 사용), `exec-fetch-generic.ts:~190`(target.host 우선), `adapters.npm/src/adapter.ts:57`·`core/src/api/client.ts:24,32`(`options.host||'gitlab.com'` — 이미 존중), `executor/exec-publish.ts:123,290`(publish).

> glpkg의 다운로더/어댑터는 이미 `options.host`를 존중하지만(adapter.ts:57), **host의 진입점이 scope-mapping**이라 skit이 임의 host를 넣으려면 H-b(groupId 필요) 또는 H-c(glpkg param)가 필요. **host만 바꾸고 group은 기존 매핑 재사용**(예: microwiseai 그룹을 다른 미러 호스트에서)하는 좁은 케이스는 H-b로 skit-only 가능.

---

## 2. group 축 (#5) — 작성자(author) axis 우선

### 체인
1. manifest `registry[scope].group` — 작성자, scope별. 최우선 (`src/types/skit.ts:160`; 이미 존재).
2. `IST_GITLAB_GROUP` env — 설치자 기본.
3. glpkg bundled-scope-map — **최후 폴백으로 강등** (`packages/core/src/config/bundled-scope-map.ts:24-29`, 현재 microwiseai/110834981/gitlab.com).

### 강등을 "안전하게" 하는 법 + skit vs glpkg 분담
- **근본 제약:** group은 **이름**인데 glpkg는 **숫자 groupId**로 조회(`findPackageInGroup(groupId,…)`). manifest/env는 이름만 제공 → **name→id 해석기가 어딘가에 필요**.
- **skit-side로 가능한 부분:**
  - 체인에서 "유효 group 이름" 선택(manifest > IST_GITLAB_GROUP). (순수 skit, 결정적.)
  - 그 이름을 glpkg로 전달(H-c의 group 버전: `GenericTargetSpec.group` 추가).
- **glpkg를 건드려야 하는 부분 (불가피):**
  - group **이름 → 숫자 id** 해석: GitLab `GET /groups/:path` 또는 `?search=` (glpkg downloader에 그룹 lookup 추가) — glpkg의 네트워크/인증 레이어 소관.
  - bundled-scope-map **강등**: 현재 `getScopeMapping`이 매핑 없으면 throw. 강등 = "manifest/env group이 있으면 bundled-map을 건너뛰고 그 group으로 discovery". 이 분기는 `resolveGenericTarget`/`getScopeMapping`이 **외부 주입 group을 우선**하도록 고쳐야 함(glpkg PR).
- **결론:** group 축은 **glpkg PR 필수**(name→id + 외부 group 우선). skit은 체인 계산 + 전달만. "skit-side 우회"는 groupId를 skit이 직접 알고 있을 때(드묾)만 가능.

---

## 3. host ↔ group 상호작용 + distkit 배선

- manifest `registry[scope] = { group, url }`: `url`(P1 proxy/registry) + `group`(P2). 둘은 독립 축 — `url`은 proxy 경로, `group`+`host`는 gitlab-direct 경로.
- distkit `buildGroupRegistryUrl(host, gitlabGroupId, ecosystem)` (`git-related/glpkg/packages/.../group-registry-url`)는 **host-agnostic**이라 host+groupId만 있으면 self-host endpoint 생성 가능. 하지만 **gitlabGroupId(숫자)** 필요 → §2 name→id 해석이 선행되어야 이 빌더를 third-party host/group에 쓸 수 있음.
- 이상적 흐름: `(IST_GITLAB_HOST 체인) + (group 이름 체인) → glpkg name→id → buildGroupRegistryUrl(host, id) → registryEndpoint → execFetch(host=IST_GITLAB_HOST)`. host/group/endpoint가 한 번에 일관.

---

## 4. config 스키마 확장 (P1 파일 공존)

`~/.config/skit/config.json` (P1의 `registryUrl`과 공존, 독립 필드):
```json
{
  "registryUrl": "https://proxy.acme.dev",
  "gitlabHost": "gitlab.acme.com",
  "gitlabGroup": "acme-group"
}
```
- `gitlabHost`: host 체인 레이어②.
- `gitlabGroup`: group 체인의 설치자 기본(= `IST_GITLAB_GROUP` env의 config 버전). manifest group보다는 하위.
- P1 `SkitConfig` 인터페이스에 `gitlabHost?`, `gitlabGroup?` 추가. 로더(`src/utils/skit-config.ts`)는 동일 fail-soft/캐시 규칙.

---

## 5. 하위호환 (무설정 시 불변 증명)

- host: env·config 없음 → 체인이 `gitlab.com` 반환 → `resolveGenericTarget`이 scopeMapping.gitlabHost(현 microwiseai 매핑=gitlab.com) 사용과 동일 → 불변.
- group: manifest·env 없음 → bundled-scope-map(microwiseai) 그대로 → 불변.
- 즉 **IST_GITLAB_HOST/IST_GITLAB_GROUP 미설정 + skit config 없음 + manifest registry 없음**이면 현재와 100% 동일. 테스트로 "무설정 → gitlab.com/microwiseai" 고정.

---

## 6. 영향 소비지점 (file:line) + glpkg 수정 필요 여부

| 축 | skit 변경 | glpkg 변경 필요? |
|---|---|---|
| host | `kit-executor.ts:48`(buildKitDirective에 host/또는 target override), `lib.ts:795/800`(resolveTarget/execFetch에 host 전달), `skit-config.ts`(gitlabHost), 신규 `getGitlabHost()` 체인 | **좁은 케이스(기존 group 유지, host만)**: H-b로 skit-only 가능. **일반 케이스**: H-c(`resolveGenericTarget`에 host param) 권장 → glpkg PR |
| group | `getGitlabGroup()` 체인(manifest>env), glpkg로 group 전달 | **필수** — name→id 해석 + 외부 group 우선 분기(`resolve-generic-target.ts`, `config/index.ts:getScopeMapping`, `bundled-scope-map` 강등) |

> **skit-only로 끝나는가?** host의 좁은 케이스만. group과 self-host 일반 케이스는 **glpkg 변경 불가피**. 따라서 P2는 **2-트랙**: (T1) skit 체인/config/전달 배선(skit-only, 지금) + (T2) glpkg의 host/group 주입 API + name→id + bundled-map 강등(glpkg PR).

---

## 7. 엣지 / 리스크 + 테스트 전략

### 엣지/리스크
- **host 스킴:** `IST_GITLAB_HOST`를 `gitlab.acme.com`(호스트명) vs `https://gitlab.acme.com`(스킴 포함) 중 무엇으로? glpkg `hostFromEndpoint`/`createDownloader`는 **호스트명** 기대(`new URL(endpoint).host`) → **호스트명 권장**, 스킴 들어오면 skit에서 정규화(strip scheme). (결정포인트)
- **부분 오버라이드 위험(H-a):** host만 바꾸고 endpoint 안 바꾸면 깨짐 → H-a 단독 금지, H-b/H-c로.
- **groupId 불일치:** 잘못된 group 이름 → glpkg discovery 404 → fail-loud 메시지 필요(현 "Package not found").
- **bundled-map 강등 시 회귀:** microwiseai 매핑을 건너뛰는 조건이 과하면 기존 사용자 깨짐 → "외부 group이 명시된 scope에 한해서만" 강등.
- **deprecated scope:set 의존 금지:** 브리지로 `glpkg config scope:set` 쓰지 말 것(사장 경로).

### 테스트 전략
- skit 체인 단위: host (env>config>gitlab.com), group (manifest>env>폴백), 스킴 정규화, fail-soft.
- skit-config 확장: gitlabHost/gitlabGroup 파싱·캐시(P1 패턴 재사용).
- 주입 배선: `buildKitDirective`/`resolveTarget` 호출에 host/group이 실려 내려가는지(모킹된 resolveTarget/execFetch로 인자 검증 — 기존 `download-kit-executor.test.ts` 패턴).
- 하위호환 고정: 무설정 → gitlab.com/microwiseai.
- (glpkg PR 쪽) name→id 해석 + 외부 group 우선 + host param 통합 테스트는 glpkg 레포에서.

---

## 8. ★ 결정 포인트 (선택 필요)

1. **host를 config에도 둘지 vs env만** — P1은 env+config. host도 `gitlabHost` config 둘지(설치 영속) vs `IST_GITLAB_HOST` env만(경량). **(추천: P1과 대칭으로 env+config 둘 다)**
2. **group 강등: skit-side 우회 가능 vs glpkg PR 필수** — 분석상 name→id 때문에 **glpkg PR 필수**. skit은 체인+전달만. **(추천: 2-트랙 — T1 skit 지금, T2 glpkg PR 별도. T2 전엔 manifest에 groupId까지 선언하는 임시 필드는 두지 않음)**
3. **`IST_GITLAB_HOST` 값 형식: 호스트명 vs 스킴 포함** — glpkg가 호스트명 기대. **(추천: 호스트명만 허용, 스킴 오면 skit에서 strip + 경고)**
4. **host 주입 구현: H-b(커스텀 ConfigManager, skit-only, groupId 필요) vs H-c(glpkg resolveGenericTarget host param)** — **(추천: H-c. host/group을 한 API로 주입해 endpoint 일관. H-b는 groupId 제약으로 반쪽)**
5. **manifest group 필드: 기존 `registry[scope].group`(이름) 유지 vs `groupId`(숫자) 추가 허용** — 숫자 id를 작성자가 선언하면 glpkg name→id 없이도 동작하나 UX 나쁨/이식성↓. **(추천: 이름 유지, id는 glpkg가 해석)**
6. **P2 범위: host 먼저(self-host 해금) vs group 먼저(폴백 강등)** — host 좁은 케이스는 skit-only로 빠르게 가치. group은 glpkg 의존. **(추천: T1에서 skit 체인/config/전달 전부 배선 → host 좁은 케이스 즉시 활성, group은 glpkg PR(T2) 대기)**

---

### 비고
핵심 메시지: **host/group 일반화는 P1(proxy)처럼 skit-only로 닫히지 않는다 — group name→id와 bundled-map 강등은 glpkg 변경이 불가피**하므로 2-트랙(skit 배선 + glpkg PR)으로 진행해야 반쪽수정을 피한다.

---

## 9. T1 구현 요약 (skit-side, 구현됨)

### 추가/변경 (skit-only, glpkg 무수정)
- `src/utils/skit-config.ts`: `SkitConfig`에 `gitlabHost?`/`gitlabGroup?` 추가 + 파싱(P1 fail-soft/캐시 규칙 동일, 비문자열 무시).
- `src/lib.ts`:
  - `DEFAULT_GITLAB_HOST='gitlab.com'` 상수.
  - `getGitlabHost()`: `IST_GITLAB_HOST` env → config `gitlabHost` → `gitlab.com`. 스킴 포함 값은 bare host로 정규화 + 경고, 공백/빈값 skip(fail-soft).
  - `getGitlabGroup(registry?, scope?)`: manifest `registry[scope].group` → `IST_GITLAB_GROUP` env → config `gitlabGroup` → `undefined`. 이름만 반환(숫자 id 없음).
- `src/distkit/kit-executor.ts`: `buildKitDirective`에 `_host?` 파라미터 추가(RESERVED/INERT, 주석 명시).
- `src/lib.ts` gitlab-direct 분기: `preferredHost=getGitlabHost()`, `preferredGroup=getGitlabGroup(undefined,scope)??opts.group` 계산 후 `buildKitDirective('gitlab', undefined, preferredGroup, preferredHost)`로 전달(INERT 배선, §H-a half-broken override는 하지 않음).

### T1에서 실제 end-to-end 동작 vs T2 전 inert
| 항목 | T1 상태 |
|---|---|
| `getGitlabHost()` / `getGitlabGroup()` resolver | ✅ **실제 동작**(pure, 테스트됨) — 다른 호출부/미래 코드가 즉시 소비 가능 |
| config `gitlabHost`/`gitlabGroup` 파싱·캐시 | ✅ **실제 동작**(테스트됨) |
| 하위호환(무설정→gitlab.com/microwiseai) | ✅ **불변**(테스트 고정) |
| **kit 다운로드에 host/group 반영** | ⛔ **INERT** — glpkg `resolveGenericTarget`가 host/group override 미수용 + `@glpkg/cli`에 `ConfigManager` export 없음(H-b 불가). 기본 gitlab.com/bundled-map 그대로 |
| self-host 설치 / 임의 group 해금 | ⛔ **T2 필요** |

### T2 활성화 지점 (glpkg PR, 별도 결정)
1. `resolveGenericTarget`/`GenericTargetSpec`에 optional `host`, `group`(이름) 수용.
2. group 이름 → 숫자 groupId 해석(GitLab `/groups/:path` 등) — glpkg 네트워크 레이어.
3. `getScopeMapping`/bundled-scope-map: 외부 주입 host/group 우선, bundled-map 최후 폴백 강등.
4. skit 측 활성화: `downloadKitViaExecutor`에서 `resolveTarget({scope,name,version, host:preferredHost, group:preferredGroup}, …)`로 한 줄 전달(현재 inert 배선을 실선으로).

### 검증
`tsc` typecheck + esbuild build clean. 신규 테스트: `skit-config.test.ts`(gitlabHost/gitlabGroup 파싱·3필드·비문자열), `lib.test.ts`(host 체인·스킴strip·precedence·blank skip / group 체인·precedence·manifest레이어 조건 / 하위호환 gitlab.com·undefined). 전체 스위트 348 pass / 4 skip / 1 pre-existing fail(profile-overlay.e2e, 픽스처 부재). **glpkg 무수정 확인.**
