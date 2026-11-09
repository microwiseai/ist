# skit-cli — group / source install: 구현계획 (C1c)

- **Status:** Planned (기능코드 대기 — glpkg 계약 A2 확정 후 착수)
- **Branch:** `feat/group-source-install` (local, push 금지)
- **Baseline:** `d760b14` (chore: release v0.1.28)
- **정본:** skit `architecture/decisions/001-skit-install-access.md` (D2 갭) + glpkg `architecture/decisions/001-group-source-install-architecture.md` §4C·§5·§6.3·§7
- **원칙:** 서버 SSOT가 access 권위 / 클라 persist는 hint / glpkg는 CLI 서브프로세스 계약 / 비파괴 추가만 / prod·push·publish 0.

---

## 0. 전제 — glpkg 선행 계약 (A2에서 확정돼야 착수)

skit은 glpkg를 **CLI 서브프로세스**로만 호출한다(라이브러리 import 아님). 아래가 확정돼야 skit 구현이 안전:

| 의존 계약 | skit 사용처 | 확정 필요 사항 |
|---|---|---|
| `glpkg install <pkg> --group <name> --source <gitlab\|proxy>` | 다운로드·dep·CLI 설치 | 플래그명·시맨틱·exit code |
| `-g = --global` 불변 (group은 `--group` 롱플래그만) | `lib.ts:481,511` 기존 `-g` = global | glpkg §5.3 충돌해결 = (a) `--group`만 (권장) |
| `--source` 우선순위 (`--source > defaults.json > proxy-config.enabled > gitlab`) | source 선택 | glpkg §5.4 |
| persist 포맷 (native manifest group-keyed `glpkg.groups`, §4C) | binding 자동기록 | 파일명·스키마·멱등쓰기 규약 |
| 클라용 **서버 발견 엔드포인트** (scope→group) | discovery-first 해석체인 4단계 | license-mgr 작업(§4B.7) — 없으면 매니페스트+번들맵+`--group`으로 degrade |

**※ glpkg 계약 미확정 시 skit은 코드 착수 금지 (본 C1 = 인벤토리+계획+브랜치+베이스라인까지).**

---

## 1. 변경 순서 (A2 확정 후)

1. **[스키마·무동작]** `types/skit.ts`에 group 차원 타입 추가 (`glpkg.groups` group-keyed) — 읽기만, 미사용. 하위호환 union.
2. **[해석기]** group 해석 체인(§5.4 canonical) 유틸 신설: `--group flag > 매니페스트 group > persisted binding > 서버발견 > 번들맵 > ERROR`. `SCOPE_GROUP_MAP`(lib.ts:74-76) 하드코딩을 이 체인의 "번들 기본맵" 5단계로 격하.
3. **[다운로드]** `downloadPackageInternal`(lib.ts:400)의 `--group microwiseai` 하드코딩 제거 → 해석된 group 주입 + `--source` 반영.
4. **[D2 갭 봉합]** `installNpmDeps`(lib.ts:481)·`installCliTools`(lib.ts:511)를 proxy 경유(Bearer/anon) 또는 `glpkg install --group <name> --source <sel>`로 전환. `_registry` 죽은 인자(lib.ts:475) 활성화.
5. **[persist]** 설치 성공 시 해석 group을 native manifest group-keyed 블록에 auto-add/update (멱등·정렬·dedup). `installed-registry.ts` 또는 프로젝트 skit.json. TOFU/불일치 경고 + `--force-rebind`.
6. **[CLI]** `index.ts`/`commands/install.ts`에 `--group <name>`·`--source <gitlab|proxy>` passthrough (short `-g`는 절대 group에 재사용 금지 = glpkg §5.3).
7. **[publish]** publish 시 실배포 group을 매니페스트에 주입/검증 (사칭 시 경고/거부).
8. **[문서]** skit `decisions/002-group-source-install.md` 산출 + 001 §Amendment 반영 + license ADR 002 정합.

---

## 2. 리스크

| 리스크 | 내용 | 완화 |
|---|---|---|
| **`-g` 충돌 (중대)** | glpkg `-g`=global, skit이 이미 `glpkg install -g`(global)로 사용(lib.ts:481). group을 `-g`로 재정의하면 소비자 파괴 | group은 **`--group` 롱플래그만**. skit 자체 CLI의 `-g`도 group에 쓰지 말 것 |
| **버전열거 우회 (미해결 선결)** | `resolveLatestVersion`/`resolveAllVersions`(lib.ts:83,415)가 GitLab API를 glpkg 토큰 직접호출 → anon `latest`/range 미지원 | proxy 버전열거 엔드포인트(glpkg/license-mgr) 대기. 없으면 `--source proxy`+latest 조합은 exact-pin 강제 |
| **persist ↔ SSOT 충돌** | 클라 group 기록이 서버 권위와 어긋남 | persist=hint로 격하, 최종 access 판정은 서버. 불일치 silent rebind 금지 |
| **타이포스쿼트 / group 바꿔치기** | 자동 persist 공격면 | TOFU + optional self-declaration cross-check(§4B.12, 기본 off) |
| **`--source gitlab` 정책 우회** | gitlab 직접경로는 group policy 전부 우회 (PAT 보유자) | 설계상 수용 = 내부접근 격리 아님(§8 caveat). 문서 명시 |
| **다중 scope 라우팅 미완** | 클라 `SCOPE_GROUP_MAP` @ist 단일, dep-graph는 5 scope | 해석기가 매니페스트 group-keyed 우선 → 하드코딩 제거로 자연 해소 |

---

## 2b. Prior multi-scope intent (스테일 테스트 = 설계 입력)

`lib.test.ts`의 `getScopesFromEnv` describe(6 테스트)는 **이전 멀티-scope 시도의 잔재**로, 심볼(`getScopesFromEnv`)이 `lib.ts`에서 제거된 상태다. **삭제하지 않고 quarantine(skip)** — 우리 기능(멀티-group/scope)과 **같은 축**이라 설계 입력으로 보존한다.

**테스트가 규정한 이전 계약 (되살릴지/폐기할지 C2 결정):**

- **심볼:** `getScopesFromEnv(): string[]` — `lib.ts`에서 named export 기대.
- **입력 소스:** 환경변수 `SKIT_REGISTRY_MAPPING` (CSV 문자열).
- **파싱 규칙(기대 반환형):**
  | 입력 `SKIT_REGISTRY_MAPPING` | 반환 |
  |---|---|
  | (미설정) | `[]` |
  | `''` (빈 문자열) | `[]` |
  | `'@ist'` | `['@ist']` |
  | `'@ist,@mwd-deps,@custom'` | `['@ist','@mwd-deps','@custom']` |
  | `'@ist , @mwd-deps , @custom'` (공백) | trim → `['@ist','@mwd-deps','@custom']` |
  | `'@ist,,@custom,'` (빈 요소) | 필터 → `['@ist','@custom']` |
  - 규칙 요약: **콤마 split → 각 요소 trim → 빈 문자열 제거**.

**C2 판단 포인트:** 이 env-CSV 방식은 §4B.6 해석체인의 "번들 기본맵/로컬 override" 축과 겹친다. 해석체인 도입 시 (a) `getScopesFromEnv`를 되살려 env override 진입점으로 흡수할지, (b) 매니페스트 `glpkg.groups`(§4C)로 완전 대체하고 env 방식 폐기할지 결정.

**✅ C2 결정 = (a) 되살림(revive).** `getScopesFromEnv()`를 `lib.ts`에 복원하고 **§4B.6 해석체인의 env-override 계층**으로 배선했다: `SKIT_REGISTRY_MAPPING` CSV의 scope들을 `resolveScopeGroup()`에서 번들 기본 group(microwiseai)으로 라우팅. 6개 테스트 un-skip(전부 pass). 근거: (1) item 3의 다중-scope 요구와 동일 축, (2) 코드변경 없이 out-of-tree scope 등록 = §4B.6 env 계층, (3) `glpkg.groups`(committed/per-project)와 상보(env=런타임 override). 폐기(b) 대신 채택.

## 3. 베이스라인 red (사전 존재, 본 작업 무관 — 참고)

- `lib.test.ts > getScopesFromEnv` ×6: 테스트가 `getScopesFromEnv()`/`SKIT_REGISTRY_MAPPING`을 import하나 `lib.ts`에 심볼 부재 (stale test, 멀티-scope 이전 시도 잔재). → 본 작업 step2 해석기와 연계해 정리 후보.
- `version-resolve.test.ts` E2E ×4: 실제 `skit install @ist/relay-kit@…` = 네트워크·glpkg 토큰 의존 (환경성 실패). **C2 이후에도 skip 유지** (proxy 편입 후 조건부 재활성 = TODO(C2 후속)).
- **build(tsc)=green.** 기능 착수 전 이 red들의 성격(스테일 vs 환경)을 고정해 회귀 기준선 확정 필요.

## 4. C2 구현 상태 (feat/group-source-install)

| 항목 | 상태 | 위치 |
|---|---|---|
| 1. `--group microwiseai` 하드코딩 제거 → glpkg discovery 위임 + `--source` 반영 | ✅ | `buildGenericDownloadCommand`, `downloadPackageInternal` |
| 2. dep/CLI proxy 우회(D2) 봉합 = `--source proxy` 기본, `-g`=global 유지, `_registry` 제거 | ✅ | `buildGlobalInstallCommand`, `installNpmDeps`, `installCliTools` |
| 3. `SCOPE_GROUP_MAP` @ist 단일 → 5-scope 번들맵 + env, `resolveScopeGroup` | ✅ | `lib.ts` bundled map |
| 4. skit.json `glpkg.groups` group-keyed 필드 + `findDeclaredGroup` | ✅(스키마+lookup) | `types/skit.ts`, `lib.ts` |
| 5. `getScopesFromEnv` 되살림(env-override) | ✅ | `lib.ts`, `lib.test.ts` |
| CLI passthrough `--group`/`--source`(+enum검증) | ✅ | `index.ts`, `commands/install.ts` |
| 버전열거 GitLab 직접호출(`lib.ts` resolveLatest/AllVersions) proxy 전환 | ⏳ 스코프밖 | proxy 버전열거 엔드포인트 대기(선결 리스크) |

- **테스트:** 187 pass / 4 skip / 0 fail (기존 169 전부 유지 = 회귀 0; +6 revived +12 신규).
- **glpkg.groups 소비(실제 install-time group 주입)** 은 discovery를 glpkg에 위임하므로 이번엔 스키마+lookup까지; 클라 직접 소비 배선은 후속(§4B.4 dep 부트스트랩).

## 5. G2 구현 상태 — skit.json policy 필드 (named condition catalog, license G1)

**정합 확인 (착수 전):** glpkg G2 코드/`--policy` 플래그는 아직 미착지(in-progress). skit publish는 **이미 `glpkg publish --generic --manifest skit.json`**(publish.ts:61)로 매니페스트 전체를 넘긴다 → ADR "**매니페스트 경유**"(§4B/§4C) 규약이 **추가 플래그 없이** 성립. 미확정 `--policy` 플래그를 하드코딩하면 publish가 깨질 수 있어 **매니페스트 경유 채택**.

| G2 항목 | 상태 | 위치 |
|---|---|---|
| 1. skit.json 네이티브 `policy` 필드 (group 필드 옆) | ✅ | `types/skit.ts SkitManifest.policy` |
| 이름 형식 검증 `^[a-z0-9]+(?:[-/][a-z0-9]+)*$` | ✅ | `POLICY_NAME_PATTERN`, `isValidPolicyName` |
| 2. glpkg 위임 시 policy 전달 배선 | ✅ (매니페스트 경유) | publish `--manifest skit.json` 자동 반송. **install-time은 서버권위 → 클라 policy 주입 안 함**(위조벡터 차단, D1) |
| 3. publish/배포 시 policy 이름 선언 propagate | ✅ | `publish.ts`: 매니페스트 policy 검증(malformed→fail-fast) + verbose/dry-run 표기 후 위임 |

- **서버 권위 / 클라 선언만:** policy는 **선언(policyRef)**일 뿐, 실조건 해석·게이팅은 **서버(license-api)**. skit은 이름만 담아 매니페스트로 반송.
- **테스트:** 190 pass / 4 skip / 0 fail (187 유지 = 회귀 0; +3 신규 policy 검증). validator는 순수함수 TDD(valid 8 / invalid 9 케이스).
- **glpkg G2 후속:** glpkg가 `--policy` 플래그 방식을 택하면 `executePublish` args에 1줄 추가로 대응 가능(매니페스트 경유와 병존 무해). install-time verify 경로는 C2의 `--source proxy` 편입으로 이미 서버 게이팅에 도달.

## 6. P1 마무리 — glpkg 규약 정합 + 버전열거

### 6a. policy 필드 위치 정정 (glpkg f7a5c3f 규약 정합) ✅
- **발견:** glpkg G2가 착지했고(f7a5c3f), 규약 = **`manifest.glpkg.policy`**(중첩, `glpkg.groups`와 동일 네임스페이스). `--policy` **플래그 없음** — glpkg가 매니페스트에서 `readPolicy(mgr.read())`로 직접 읽어 `policyRef`로 서버 전달. 정규식 = license G1 동일.
- **정정:** 이전 G2(da0ec6e)의 **top-level `policy` → `glpkg.policy`로 이전.** glpkg가 실제로 읽는 위치에 배치.
- `readManifestPolicy()`(types/skit.ts) 신설 = glpkg `readPolicy` 미러(`glpkg.policy` 읽기, malformed→throw, 미선언→undefined). publish.ts가 이걸로 검증·표기.
- **install-args 배선:** 별도 불필요 — glpkg가 매니페스트를 스스로 읽음. skit은 필드를 올바른 위치에 두는 것으로 완료. skit의 kit 다운로드(`glpkg install --generic`)에서 설치대상 kit의 policy는 서버권위(publish 시 서버 저장).
- **⚠ glpkg-side 갭(조율 항목):** glpkg의 **generic publish 경로(`publishGeneric`)는 policy를 읽지/전달하지 않음** — `readPolicy`는 npm publish 경로(package.json)만. skit은 `--generic --manifest skit.json`으로 publish → 현재 glpkg가 skit.json의 `glpkg.policy`를 generic 경로에서 forward하지 않음. **glpkg-mgr에 generic 경로 policy forward 요청 필요**(skit은 필드를 규약대로 배치 완료; 서버 도달은 glpkg generic 경로 보강 후).

### 6b. 버전열거 proxy 엔드포인트 소비 — ✅ 완료 (license F1 계약 도착)

**F1 계약(확정본):** `GET {proxyBase}/@{scope}/{pkg}/versions[?range=<semver>]` — anon, 헤더 불필요.
- **200:** `{ name, versions[](semver desc), latest, [range, rangeSupported, resolved] }`  ·  **404:** `{ error }`
- 서버 range: exact/`^`/`~`/`>=`/wildcard 지원. 미지원(hyphen·`||`·`<`류)→`rangeSupported:false`+`resolved:null` → 클라가 `versions`에서 해석.
- 문서: `registry-proxy/docs/group-source-install/F1-version-endpoint-contract.md`.

**배선:**
- `resolveLatestVersion` → **async, F1 fetch**. GitLab Packages API 직접호출(`curl -H PRIVATE-TOKEN`, group.id) **완전 제거** = glpkg 토큰 의존 제거·anon 지원.
- `resolveAllVersions`(GitLab direct) **삭제** → `fetchVersionMetadata(name, range?)` 신설(F1 파서, 404/malformed 처리).
- `resolveRequestedVersion(name, requested)` 신설: exact→그대로(fetch 안 함), latest→`.latest`, range→서버 `resolved`(rangeSupported) 우선·아니면 `resolveVersion(versions, range)` 클라 폴백(F1 권장).
- `downloadPackageInternal` 양 브랜치 await(proxy=전량 resolve, glpkg-direct=range만 pre-resolve·latest는 glpkg 네이티브).
- base URL = proxy 상수(`getRegistryUrl()`/`REGISTRY_PROXY_URL`) 재활용. `SCOPE_GROUP_MAP`/`resolveScopeGroup`은 group-resolution 체인용으로 유지(버전열거는 이제 서버 scope→group). 죽은 `knownScopes` 제거.

**TDD:** +8 F1 테스트(URL빌드·range인코딩·no-scope·404 / exact-무fetch·latest·server-resolved·클라폴백), 전부 mocked fetch(네트워크 0). version-resolve의 obsolete 2건(unknown-scope·network integration)은 mocked 3건으로 대체(카운트 유지). **202 pass / 4 skip / 0 fail** (194 유지 = 회귀 0).
