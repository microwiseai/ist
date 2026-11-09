# P2 T2 설계 — glpkg host/group 주입 (또는 skit-only 대안) 타당성

> 상태: **설계·타당성 조사 (DRAFT)** · glpkg 코드 변경/커밋 없음 (읽기 전용) · skit T1은 미커밋 보존.
> 목표: P2 host/group 일반화를 end-to-end로 활성화하기 위해 glpkg(`git-related/glpkg`, `@glpkg/cli`)에 필요한 변경 설계 + blast radius 평가 + **glpkg 안 건드리는 대안** 현실성 판정.
> 연관: `docs/p2-host-group-generalization-design.md`(T1), `docs/cross-tool-generality-analysis.md`.

---

## 0. 현재 경로 사실관계 (파일:라인)

- skit gitlab-direct 다운로드: `resolveGenericTarget({scope,name,version}, token)` → `execFetchGeneric(directive, target, …)` (`skit src/lib.ts` gitlab 분기, T1 배선 지점).
- `resolveGenericTarget(pkg, token, configManager=createConfigManager())` (`glpkg packages/cli/src/executor/resolve-generic-target.ts:74`):
  - `getScopeMapping(scope)` (`packages/config/src/index.ts:461`) → `ScopeMapping{group,groupId:number,gitlabHost,registryUrl}` 또는 **null**.
  - null이면 **throw "No scope mapping found…"** (`resolve-generic-target.ts:81`).
  - `createDownloader(scopeMapping.gitlabHost, token).findPackageInGroup(scopeMapping.groupId, …)` → projectId/versions.
  - 반환 `FetchGenericTarget{scope,name,version,registryEndpoint,projectId,host,packageName,filename}` (`resolve-generic-target.ts:113-122`).
- `execFetchGeneric` 기본 드라이버는 **`projectId + filename + host + packageName + version`만** 필요(`exec-fetch-generic.ts:110-133`); `registryEndpoint`는 gitlab에선 informational.
- glpkg에 **group 이름→id 해석 이미 존재**: `GET https://{gitlabHost}/api/v4/groups/{encodeURIComponent(group)}` (`packages/config/src/index.ts:519-530`; `packages/core/src/api/client.ts:121`).
- `@glpkg/cli` export: `execFetchGeneric`, `resolveGenericTarget`, `resolveInstallDirective`, `configCommand/installCommand/publishCommand` + 타입 (`packages/cli/src/index.ts:19-70`). **`ConfigManager`/`createConfigManager` 미export.**

---

## 1. host/group 주입 API (Approach A — glpkg param)

### 구체안
`GenericTargetSpec`(`resolve-generic-target.ts:50-57`)에 optional 필드 추가:
```ts
export interface GenericTargetSpec {
  scope: string;
  name: string;
  version: string;
  host?: string;   // NEW: 설치자 지정 gitlab host (bare). 없으면 scope-mapping/기본.
  group?: string;  // NEW: 작성자/설치자 지정 group NAME. 없으면 scope-mapping/bundled.
}
```
`resolveGenericTarget` 로직 분기(원 시그니처 유지, 하위호환):
```
if (pkg.host || pkg.group) {
  const host = pkg.host ?? <기존 scope-mapping.gitlabHost ?? 'gitlab.com'>;
  const groupName = pkg.group ?? <scope-mapping.group>;
  const groupId = await resolveGroupInfo(groupName, host).id;   // ← config/index.ts:519-530 재사용
  // findPackageInGroup(groupId, …, host) → projectId/versions/filename
} else {
  // 기존 경로 그대로 (getScopeMapping → null이면 throw)
}
```
- **시그니처 변경 영향**: 필드가 **optional**이라 기존 호출부(값 미전달)는 무변화. glpkg 내부 호출부(installCommand 등)와 skit 기존 호출은 그대로 컴파일·동작.

## 2. group 이름→숫자 id 해석

- **위치**: 이미 있는 `resolveGroupInfo`류(`config/index.ts:519-530`, `GET /groups/{encoded}`) 또는 core `api/client.ts:121`를 `resolveGenericTarget`의 신규 분기에서 호출. **새 네트워크 코드 거의 불필요** — 기존 그룹 조회 재사용.
- **익명 vs 토큰**: public group은 익명 200, private는 PAT(현 authPort 토큰 전달). 기존 `findPackageInGroup` 인증과 동일.
- **캐싱**: 설치 1회당 1 lookup. 멀티 패키지 루프면 groupName→id 메모(맵) 권장(선택).
- 기존 `findPackageInGroup(groupId)` **앞단에** name→id 한 단계 추가하는 형태 → 최소 침습.

## 3. bundled-scope-map 강등

- 현재 throw 지점은 `getScopeMapping`이 아니라 **`resolveGenericTarget:81`**(null 체크). `getScopeMapping`(`config/index.ts:461`)은 그냥 `scopes[scope] || null` 반환(bundled 병합은 `loadScopeRegistry` 내부).
- 강등 = §1의 분기로 자연 달성: **`pkg.group`/`pkg.host`가 오면 getScopeMapping/bundled를 건너뛰고** 주입값으로 discovery. 주입 없으면 기존 경로(scope-mapping→bundled microwiseai) 그대로.
- **하위호환**: 주입 없을 때 코드 경로 불변 → microwiseai(bundled 110834981/gitlab.com) 100% 무변화. 강등은 "외부 주입이 명시된 scope에 한해서만" 발동.

## 4. ConfigManager export 이슈

- **param 방식(Approach A)은 ConfigManager export가 불필요** — 주입 seam이 `resolveGenericTarget`의 인자라서. `@glpkg/cli`가 ConfigManager를 export 안 하는 현 상태 그대로 둬도 됨.
- ConfigManager export 추가는 H-b(커스텀 CM) 용인데, H-b는 groupId 확보 문제로 반쪽 → **불채택**. ∴ **param > export**.

## 5. cross-repo 전파 체인 (Approach A)

1. glpkg 수정(`resolve-generic-target.ts` + spec) + glpkg 테스트.
2. `@glpkg/cli` **버전 bump** → publish. 배포처: `microwiseai/glpkg.cli` 프로젝트(gitlab registry). skit은 이 패키지를 **devDependency로 번들**하므로, skit이 받는 곳(gitlab registry `@glpkg/cli`)에 새 버전 필요. (npmjs @glpkg/cli 0.14.2와의 스큐는 skit이 devDep을 gitlab에서 받으면 무관.)
3. skit `package.json` devDependencies `@glpkg/cli` 버전 올림 + `npm install`.
4. **c1-noskew 확인**: skit의 distkit/schema peer가 새 `@glpkg/cli`의 peer와 일치해야 함(`src/distkit/__tests__/c1-noskew.test.ts`). glpkg가 distkit 안 올리면 무변화.
5. skit **esbuild 재번들**(`scripts/build.mjs`) → 새 `@glpkg/cli` 인라인.
6. skit 버전 bump + **dual-publish**(`publish:all`, gitlab+npmjs) — 릴리스 누적 정책에 맞춰.
7. skit T1 배선을 실선으로: **한 줄** — `resolveTarget({scope,name,version, host:preferredHost, group:preferredGroup}, token)` (현 `src/lib.ts` gitlab 분기의 resolveTarget 호출).

## 6. blast radius + glpkg 릴리스

- **glpkg lib 소비자**: (a) glpkg 자체 CLI/commands, (b) **skit**. **snapshot은 `@glpkg` 의존 없음**(snapshot core package.json 확인 — registry-proxy HTTP만 사용). ∴ 외부 소비자 skit뿐.
- optional param 추가라 glpkg 내부 호출부·skit 기존 호출 **무영향**(backward-compatible). 강등도 주입 시에만 → 회귀 표면 최소.
- glpkg 릴리스 절차: glpkg 자체 vitest + `@glpkg/cli` 번들(자체 esbuild) → gitlab publish. (skit과 유사.)

## 7. 작업량 견적 + 위험도

| 항목 | 견적 | 위험 |
|---|---|---|
| glpkg `resolve-generic-target` 분기 + spec 필드 | **소~중** | 낮음(기존 name→id·findPackageInGroup 재사용) |
| name→id 결선 | **소** | 낮음(이미 존재) |
| 강등(주입 우선) | **소** | 낮음(주입 시에만) |
| glpkg 테스트/번들/publish | **중** | 낮음 |
| skit devDep bump + 재번들 + 재배포 | **중** | 중(cross-repo 조율·noskew) |
| skit 실선 한 줄 | **소** | 낮음 |
- **총합: 중.** 최대 위험은 코드가 아니라 **cross-repo 조율(버전·noskew·재배포 순서)**.
- **최종 실선 위치**: `skit src/lib.ts` gitlab 분기 `resolveTarget(...)` 호출에 `host/group` 추가(1줄) + `buildKitDirective`의 `_host` inert 주석 해제.

---

## 8. ★ 결정 포인트 — 특히 "glpkg 안 건드리는 대안" 판정

### (DP-A) Approach A(glpkg param) vs Approach B(skit-only 직접 GitLab API)
**Approach B 현실성 평가 (요청 핵심):**
- **기술적으로 가능함.** `execFetchGeneric`는 skit이 이미 import하고, 기본 드라이버는 `projectId+filename+host+packageName+version`만 요구(§0). skit이 GitLab API 3콜로 직접 Phase-A를 구성해 `FetchGenericTarget`를 만들어 `execFetchGeneric`에 넘기면 **`resolveGenericTarget`를 우회 → glpkg 무수정**으로 끝난다:
  1. `GET {host}/api/v4/groups/{encodeURIComponent(group)}` → groupId (public 익명 / private PAT).
  2. `GET {host}/api/v4/groups/{groupId}/packages?package_name=@scope/name` → projectId + versions.
  3. `GET {host}/api/v4/projects/{projectId}/packages/{pkgId}/package_files` → filename.
  그 후 `execFetchGeneric(buildKitDirective('gitlab',…,host), {scope,name,version,host,projectId,filename,packageName}, {outputDir}, authPort)`.
- **비용/리스크:**
  - glpkg의 `findPackageInGroup`/`getPackageFileName`/group-lookup을 **skit이 중복 구현** (~100-150줄 + 테스트).
  - **glpkg가 명시적으로 금지한 경계 위반**: `resolve-generic-target.ts:7` 주석 — *"…without reimplementing getScopeMapping/findPackageInGroup (a boundary-rules violation)"*. 즉 skit이 executor를 소비하는 no-skew 아키텍처의 취지를 정면 위배.
  - GitLab REST API 형태에 skit이 재결합(단 host는 파라미터화되므로 일반성 목표엔 부합). 과거 skit이 direct GitLab call을 proxy F1으로 대체했던 방향(`fetchVersionMetadata` 주석)과 역행.
  - glpkg의 향후 수정/버그픽스 이득을 skit이 못 받음(드리프트).
- **추천: 원칙적으로 Approach A(glpkg param).** 아키텍처 정합(단일 discovery SSOT) + blast radius 소 + glpkg에 name→id 이미 존재로 PR이 중(中). **Approach B는 "cross-repo 조율이 당장 불가능/급할 때의 전술적 스톱갭"**으로만 — 채택 시 위 경계위반을 문서화하고 T2-A로 수렴하는 부채로 관리.

### (DP-B) name→id를 glpkg에 둘지 vs skit이 직접
- glpkg(A): 이미 있음, 재사용, 경계 준수. **추천.**
- skit(B): 중복·경계위반. 비추천(스톱갭 한정).

### (DP-C) 주입 API 형태: `GenericTargetSpec`에 host/group optional 필드
- vs 별도 오버로드/옵션 객체. **추천: optional 필드**(최소 침습, 하위호환).

### (DP-D) 강등 발동 조건
- "주입(host or group) 있을 때만 bundled 우회" vs "항상 주입 우선". **추천: 주입 있을 때만** — microwiseai 무변화 보장.

### (DP-E) cross-repo 릴리스 타이밍
- P2-T2 glpkg PR을 **독립 릴리스**(@glpkg/cli bump) 후 skit 재번들 vs 누적 대기. **추천: glpkg는 즉시 릴리스, skit은 누적 정책 따라 다음 skit 릴리스에 합류.**

---

### 결론
- **glpkg 안 건드리는 대안(B)은 기술적으로 가능**하나, glpkg가 명문화한 경계(no-skew, discovery 비중복)를 위반하고 코드 중복을 낳는다. **권장은 A(glpkg param)** — glpkg에 group name→id·findPackageInGroup이 이미 있어 PR 규모가 중이고 blast radius가 작다(외부 소비자 skit뿐, snapshot 무관, optional param이라 하위호환).
- 본 문서는 조사·설계이며 glpkg/ skit 코드 변경·커밋 대상이 아니다. skit T1은 미커밋 보존.
