# P2-B 설계 — `skit browse` 일반화 (group 1차 + host 주입)

> 상태: **설계 초안 (DRAFT)** · 코드/커밋 없음.
> 목표: `browse`를 group-primary로 바꾸고 host를 주입 가능하게 해, gitlab.com 하드코딩·레거시 `gitlab-config` 의존·이름 휴리스틱·scope→group 역매핑 가정을 제거.
> 연관: `docs/p1-registry-generalization-design.md`, `docs/p2-host-group-generalization-design.md`(getGitlabHost/getGitlabGroup 체인), `docs/cross-tool-generality-analysis.md`.

---

## 0. 현 `src/commands/browse.ts` 코드 맵 + 결함

| 구간 | 내용 | 결함 |
|---|---|---|
| `:27-37` `getScopeInfo` | `execSync('gitlab-config scope get <scope>')` | **레거시 gitlab-config 바이너리 의존**; scope→group 역매핑(1:1 가정) |
| `:42-51` `getGitLabToken` | `execSync('gitlab-config get')` | 레거시 바이너리; **토큰 필수 경향**(없으면 :113 에러 종료) |
| `:56-70` `fetchPackages` | `https://gitlab.com/api/v4/groups/${groupId}/packages?package_type=generic` | **gitlab.com 하드코딩**; 토큰 무조건 헤더 |
| `:91-109` handler | 입력 `org`(=@scope) → `getScopeInfo` | **입력이 scope인데 group을 역매핑** (같은 scope가 여러 group에 있을 수 있어 틀림) |
| `:123-128` 필터 | `name.includes('skit')||'-kit'||startsWith('ist__')` | **이름 휴리스틱**(부정확) |
| `:152-156` 표시 | `ist__x` → `@ist/x` 재구성 | generic `scope__name` 네이밍 의존(이건 유지할 단서) |
| 등록 `src/index.ts:79-82` | `.command('browse <org>')` → `browseCommand(org, options)` | arg 의미가 scope |

## 1. 새 인자 / 흐름 (확정 방향)

```
skit browse <group> [--scope @ist] [--json]
```
- `<group>`: **실제 GitLab group PATH** (예 `microwiseai`, `microwiseai/sub`). primary.
- `--scope @ist`: 선택 필터 — 그룹 결과를 scope로 정확 필터.
- 흐름:
  1. `host = getGitlabHost()` (P2 체인: IST_GITLAB_HOST → config → gitlab.com).
  2. `token = resolveAmbientGitlabToken()` (kit-executor 재사용; null=익명).
  3. `groupId = <group name→id>` (host/token로; 아래 §3).
  4. `packages = <group packages, package_type=generic, paginated>`.
  5. `--scope` 있으면 §2의 정확 필터 적용, 없으면 전체 generic.
  6. name→버전 그룹핑(최신) + 표시(`scope__name` → `@scope/name` 재구성).

## 2. ★ 중요 정정 — generic 패키지 네이밍 (확정 방향의 `@scope/` 가정 오류)

확정 방향은 "npm 패키지명이 `@scope/name`이라 `name.startsWith('@ist/')`로 필터"였으나, **skit 킷은 npm이 아니라 GENERIC 패키지로 게시**된다. `toRegistryFormat('@ist/foo-kit') = 'ist__foo-kit'` (`src/lib.ts`): `@` 제거, `/`→`__`. 따라서 그룹의 generic 패키지 name은 **`ist__foo-kit`** (scope__name), `@ist/foo-kit`이 아니다.

→ **`--scope` 필터는 `@scope/`가 아니라 registry-format 접두사로**:
```
scopePrefix('@ist')      = 'ist__'
scopePrefix('@mwd-tools') = 'mwd-tools__'   // = scope.replace(/^@/,'') + '__'
filter: pkg.name.startsWith(scopePrefix(scope))
```
이는 **정확**(휴리스틱 아님)하며 기존 `includes('skit')||'-kit'` 휴리스틱을 대체한다. `--scope` 없으면 그룹의 **전체 generic** 패키지 나열(휴리스틱 필터 없음). 표시는 `ist__foo-kit` → `@ist/foo-kit` 재구성, 비정형 이름은 원문 표시.

> (결정포인트: 만약 향후 킷을 npm `@scope/name`으로도 게시한다면 package_type=npm + `@scope/` 필터가 필요 — 현재는 generic 단일.)

## 3. 재사용할 glpkg API 조사 결과

- `@glpkg/core`(`packages/core/src/api/client.ts`)에 **이미 존재**:
  - `GitLabApiClient.getGroup(name)` → `GroupInfo{id}` (name→id; `:119`).
  - `GitLabApiClient.listPackages({groupId, packageType})` → `PackageListItem[]` (`:157`, `/groups/:id/packages` + `package_type`/페이지네이션 내장).
  - `createClient({host, token})` + 타입 `ListPackagesOptions`/`PackageListItem` **export됨**(`core/src/index.ts:26-48`).
- **그러나 skit이 import하는 `@glpkg/cli`는 이들을 re-export하지 않는다**(`execFetchGeneric`/`resolveGenericTarget`만). skit node_modules엔 `@glpkg/core`가 직접 없음(@glpkg/cli는 zero-dep 번들이라 core를 인라인).
- `@glpkg/core`는 npmjs에 `0.3.6`(stale), gitlab에 `0.6.x`(@glpkg/cli가 번들한 버전) — 버전 스큐 주의.

→ **client 접근 3옵션 (결정포인트 §7-A):**
- **(A) `@glpkg/cli`가 `createClient`(+타입) re-export** → skit이 `import { createClient } from '@glpkg/cli'`. 기존 번들 재사용, 단일 소스, 중복 없음. **cross-repo**(glpkg 0.14.6 bump + skit devDep bump).
- **(B) skit devDep `@glpkg/core`(gitlab 0.6.x) 추가** → 직접 import. glpkg 무변경이나 private-gitlab 의존 1개 추가(lockfile 라우팅) + 번들 증가 + @glpkg/cli 번들 core와 버전 정합 관리.
- **(C) skit이 GitLab REST 직접 호출** — `GET {host}/api/v4/groups/{encodeURIComponent(group)}`(name→id) + `GET {host}/api/v4/groups/{id}/packages?package_type=generic&per_page=100`(+페이지네이션). host/token은 체인. 새 의존 0, cross-repo 0. 단 2개 GET을 자체 구현(read-only라 경계부담 작음).

## 4. host/group/token 체인 배선 + 제거 지점

- **host**: `getGitlabHost()`(`src/lib.ts`, P2) 재사용 → `gitlab.com` 하드코딩(`browse.ts:57`) 제거.
- **token**: `resolveAmbientGitlabToken()`(`src/distkit/kit-executor.ts`, export됨) 재사용(GITLAB_TOKEN env / ~/.config/glpkg|gitlab-config/token; null=익명) → `gitlab-config get`(`:44`) 제거. **토큰 없어도 public group은 조회**(익명), 있으면 private.
- **group→id**: §3 (A/B/C 중 택) → `gitlab-config scope get`(`:29`) 및 scope→group 역매핑 가정 제거.
- **필터**: §2 scope-prefix 정확 필터 → 휴리스틱(`:123-128`) 제거.
- **registryUrl/ScopeInfo 인터페이스**: 불필요해짐(제거).

## 5. 하위호환 / 전환 전략

현 `skit browse @ist`(arg=scope) → 신 `skit browse <group>`(arg=group). **arg 의미가 바뀐다**(breaking).
- **(전환 옵션, 결정포인트 §7-B)**:
  - **(i) Clean break + 힌트**: arg를 group으로 처리. arg가 `@`로 시작하면 경고: *"browse는 이제 GitLab group을 받습니다(스코프 아님). 예: `skit browse microwiseai --scope @ist`"* 후, `@` 제거한 값을 group path로 시도(우연히 group명일 수도). **추천.**
  - (ii) `--scope`만 주고 group 생략 시 에러(그룹 필수) + 사용법 출력.
  - (iii) deprecated 별칭 레이어(scope→bundled group 추정) — bundled-map(microwiseai) 재도입이라 일반성 역행, 비추천.
- 메시지/usage 갱신: `.command('browse <group>')`, description에 `--scope` 예시.

## 6. 엣지 / 리스크 + 테스트

### 엣지/리스크
- **group 없음/오타** → getGroup 404 → fail-loud "group not found on {host}".
- **private group + 토큰 없음** → 403 → "set GITLAB_TOKEN (or it is private)". 익명 public은 정상.
- **페이지네이션**: per_page=100 + 다음 페이지(link header/`x-total-pages`). (A/B의 listPackages는 내장; C는 직접 루프 필요.)
- **nested group path**: `microwiseai/sub` → `encodeURIComponent` 필요(`/`→`%2F`).
- **비-generic/비정형 이름**: 필터 없는 전체 나열 시 `scope__name` 아닌 것도 나올 수 있음 → 원문 표시, scope 필터 시 자연 제외.
- **host 스킴**: getGitlabHost가 bare host 보장(P2) → `https://${host}/...` 조립.

### 테스트 (fetch/client 모킹, 오프라인)
- group→id 해석(+nested path 인코딩), listPackages 페이지네이션 병합.
- `--scope @ist` → `ist__` 접두사 정확 필터; `--scope` 없음 → 전체 generic.
- 익명(토큰 null) 경로 + private 403 메시지.
- host 체인: IST_GITLAB_HOST 주입 시 그 host로 요청(요청 URL 캡처 검증).
- `@`-prefixed arg 경고 + group 처리.
- `--json` 출력 형태.
- 표시 재구성 `ist__foo-kit@1.2.3` → `@ist/foo-kit@1.2.3`.

## 7. ★ 결정 포인트

**A. glpkg client 접근 방식** — (A) @glpkg/cli re-export(cross-repo) / (B) skit devDep @glpkg/core / **(C) skit 직접 REST 2-GET**.
- **추천: (C)**. browse는 read-only·단순(2 GET), host 파라미터화로 일반성 목표 달성, cross-repo/신규 의존 0. 경계부담은 install 좌표 경로와 달리 미미. (단일 소스 고집 시 (A), 단 0.14.6 bump 필요.)

**B. 하위호환 전환** — (i) clean break+힌트 / (ii) group 필수 에러 / (iii) deprecated 별칭.
- **추천: (i)** — arg=group, `@`-prefixed면 경고+힌트. bundled-map 재도입(iii)은 일반성 역행이라 배제.

**C. `--scope` 필터 기준** — **generic `scope__` 접두사**(확정 방향의 `@scope/`는 generic에 안 맞음, §2).
- **추천: scope-prefix**(`@ist`→`ist__`). 정확·휴리스틱 제거. (npm 게시 도입 시 package_type=npm 분기 추가는 후속.)

**D. 토큰 정책** — 익명 우선(public), 토큰 있으면 private.
- **추천: 익명 허용**(현재의 "토큰 필수"를 완화) — 일반성/무토큰 public 열람.

**E. `--group`/`--host` 플래그 명시 제공 여부** — env/config 외에 `--host`/명시 group만으로 충분.
- **추천: group은 위치인자(필수), host는 체인(env/config) — 필요 시 `--host` 플래그 추가는 선택**(P2 getGitlabHost와 일관되게 env 우선).

---

### 비고
본 문서는 설계 초안이며 구현/커밋 대상이 아니다. 핵심: browse를 **group-primary + host 주입 + generic `scope__` 정확필터**로 재설계하면 gitlab-config·gitlab.com·휴리스틱·scope역매핑이 모두 제거된다. client 접근은 read-only 특성상 **skit 직접 REST(C)**를 추천(cross-repo 회피), host/token은 P2 체인 재사용.
