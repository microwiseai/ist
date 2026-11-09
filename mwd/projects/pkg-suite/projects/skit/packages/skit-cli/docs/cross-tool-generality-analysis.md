# Cross-tool Generality 분석 — glpkg ↔ skit ↔ snapshot 의 registry/proxy/host 설정 공유·전파

> 상태: **리뷰용 초안 (DRAFT)** · 코드 변경 없음 · 커밋 대상 아님
> 목적: skit P1(기본 proxy 탈-소유자화)을 세 도구 일관된 그림의 일부로 만들기.
> 대상:
> - skit-cli: `integrated-session-tools/projects/skit/packages/skit-cli`
> - glpkg: `git-related/glpkg` (packages/cli, core, config, repo-visibility, adapters.npm)
> - snapshot: `other-tools/projects/snapshot/packages/core`

---

## 1. 도구별 Source of Truth (하드코딩 / env / config / manifest)

### 1.1 skit-cli
- **하드코딩 상수:** `src/lib.ts:20` `REGISTRY_PROXY_URL = 'https://registry-proxy.sisung-kim1.workers.dev'`.
- **기본값 결정:** `src/lib.ts:79-80` `getRegistryUrl() = process.env.SKIT_REGISTRY || REGISTRY_PROXY_URL`.
- **env:** `SKIT_REGISTRY`(proxy/registry base), `SKIT_SESSION_ID`, `GITLAB_TOKEN`.
- **config 파일:** 없음 (P1에서 신설 예정: `~/.config/skit/config.json`).
- **manifest:** `registry[scope].url`/`.group`(`src/types/skit.ts:160`), `glpkg.groups`, `glpkg.group`, `glpkg.policy`.
- **gitlab host:** skit 자체엔 없음 — kit-tarball gitlab 경로를 glpkg 실행기(`execFetchGeneric`)에 위임, host 주입 경로 없음(`src/distkit/kit-executor.ts:48` `buildKitDirective`에 host 파라미터 無).

### 1.2 glpkg
- **하드코딩 상수:**
  - `packages/repo-visibility/src/closure.ts:18-19` `REGISTRY_PROXY_URL = process.env.REGISTRY_PROXY_URL || 'https://registry-proxy.sisung-kim1.workers.dev'` (**동일 worker**, 단 env 이름은 `REGISTRY_PROXY_URL`).
  - `packages/repo-visibility/src/closure.ts:21` `DEFAULT_GROUP = process.env.SNAPSHOT_GITLAB_GROUP || 'microwiseai'`.
  - **bundled scope→group 맵** `packages/core/src/config/bundled-scope-map.ts:24-29`: `ist/glpkg/microwiseai/mwd-tools/mwd-deps/mwd → { groupId: 110834981, group: 'microwiseai', gitlabHost: 'gitlab.com' }`. ← glpkg 이름해석 폴백(“bundled map”).
  - `gitlab.com` 기본 다수: `packages/adapters.npm/src/registry.ts:8`, `packages/core/src/api/client.ts:24` (`DEFAULT_HOST`), `packages/cli/src/executor/exec-publish.ts:123,290`, `exec-fetch-generic.ts:94,98`, `packages/publisher/src/generic/generic-publisher.ts:41` 등.
- **기본값 결정:** host = `options.host || config.getDefault('host') || 'gitlab.com'` (`packages/cli/src/commands/repo.ts:200,492,544`, `config.ts:95 --host 기본 gitlab.com`). proxy(`--source proxy`) = `glpkg config proxy:set <url>`(영속 config) 또는 group에서 합성(`packages/cli/src/commands/install.ts:768 buildGroupProxyUrl`).
- **env:** `REGISTRY_PROXY_URL`, `SNAPSHOT_GITLAB_GROUP`, `GITLAB_TOKEN`, `GITLAB_GROUP_ID`, `XDG_CONFIG_HOME`, `REPO_VISIBILITY_CONFIRM`.
- **config 파일:** `~/.config/glpkg/`(XDG) — 토큰(`~/.config/glpkg/token`) + scope/host/proxy persisted config (`glpkg config host/proxy:set`).
- **manifest:** `glpkg.group`/registry 블록 읽어 publish/discovery.

### 1.3 snapshot
- **중앙 config** `packages/core/src/lib/config.ts`:
  - `:11` `REGISTRY_PROXY_URL = process.env.REGISTRY_PROXY_URL || 'https://registry-proxy.sisung-kim1.workers.dev'` (**동일 worker**).
  - `:14` `LICENSE_API_URL = ... || 'https://license-api.sisung-kim1.workers.dev/api'`.
  - `:17` `GITLAB_GROUP_ID = process.env.GITLAB_GROUP_ID || '110834981'`.
  - `:23-25` `VENDOR_NAME`/`STORE_URL`/`PACKAGE_NAME` (SNAPSHOT_* env || microwiseai 기본).
- **기본값 결정:** 위 config 상수(env-우선, owner 폴백)를 lib 전반에서 import (`transitive-resolver.ts:8`, `access-sync.ts:10`, `gitlab.ts:10`, `package-resolver.ts:10`).
- **env:** `REGISTRY_PROXY_URL`, `GITLAB_GROUP_ID`, `GITLAB_TOKEN`, `SKIT_REGISTRY`, `SKIT_SESSION_ID`, `LICENSE_API_URL`, `SNAPSHOT_LICENSE_KEY`, `IST_SESSION_TOKEN` 등.
- **config 파일:** 별도 파일 없음 — 전부 env || 하드코딩.
- **manifest:** snapshot manifest(패키지 목록) — proxy/host는 config.ts가 단독 결정.
- **gitlab host:** snapshot은 모든 접근을 proxy 경유로 설계(`gitlab.ts:4` “All package access MUST go through registry-proxy”) → gitlab host 직접 언급 적음, GROUP_ID만 보유.

---

## 2. Config 전파 흐름 (snapshot → skit → glpkg)

```
[snapshot]  config.ts:11  REGISTRY_PROXY_URL = env.REGISTRY_PROXY_URL || <owner worker>
     │
     │ skit 호출 시 env 주입
     ▼
[snapshot→skit]  skit-adapter.ts:148-149
     env['SKIT_SESSION_ID'] = options.sessionId
     env['SKIT_REGISTRY']   = REGISTRY_PROXY_URL        ← snapshot proxy를 skit에 전파
     (in-process 경로도 동일: skit-adapter.ts:188-221 process.env 일시 설정/복원)
     │
     ▼
[skit]  lib.ts:80  getRegistryUrl() = env.SKIT_REGISTRY || REGISTRY_PROXY_URL(skit 자체 const)
     │   소비: 버전해석(lib.ts:285), 프록시 tarball(lib.ts:650), npm-deps 프록시(lib.ts:973)
     │
     │ clean box 부트스트랩
     ▼
[skit→glpkg]  ensureGlpkgBootstrap (lib.ts:1160) → planGlpkgBootstrap (lib.ts:1082)
     → `glpkg config proxy:set <getRegistryUrl()>` + `proxy:enable`   ← skit이 glpkg proxy를 설정
     │
     ▼
[glpkg]  --source proxy → glpkg config proxy 사용 (install.ts)
         --source gitlab → bundled-scope-map / config host / --host 로 gitlab host·group 해석
         repo-visibility/closure.ts:19 → env.REGISTRY_PROXY_URL || <owner worker> (독립 경로!)
```

**핵심:** snapshot이 주도하면 `SKIT_REGISTRY`로 proxy가 skit까지 전파되고, skit이 다시 `glpkg config proxy:set`으로 glpkg까지 밀어넣는다. 즉 **snapshot→skit→glpkg 전파선은 존재**하나, 각 도구가 **자체 owner-worker 폴백을 따로** 들고 있어 “주입 없을 때”는 제각각 owner로 수렴한다.

---

## 3. 불일치 / 중복 / 반쪽수정 위험

### 3.1 동일 proxy 상수 3중 하드코딩
- skit `lib.ts:20`, glpkg `repo-visibility/closure.ts:19`, snapshot `config.ts:11` — **같은 `https://registry-proxy.sisung-kim1.workers.dev`가 세 곳에 각자**. 한 곳만 바꿔도 나머지 둘은 그대로.

### 3.2 env 이름 불일치
- skit: **`SKIT_REGISTRY`**. glpkg·snapshot: **`REGISTRY_PROXY_URL`**.
- snapshot이 `skit-adapter.ts:149`에서 `SKIT_REGISTRY = REGISTRY_PROXY_URL`로 **브리지**해 런타임엔 맞춰지지만, **standalone skit**(사용자가 직접 `skit install`)은 `SKIT_REGISTRY`만 보고, **standalone glpkg**는 `REGISTRY_PROXY_URL`만 본다 → 사용자가 “하나의 env”로 셋을 못 맞춘다.

### 3.3 group/host 소유자 편향
- snapshot `GITLAB_GROUP_ID || '110834981'`(config.ts:17), glpkg `SNAPSHOT_GITLAB_GROUP || 'microwiseai'`(closure.ts:21) + `bundled-scope-map.ts:24-29`(110834981/microwiseai/gitlab.com).
- skit은 자체 scope→group 하드코딩을 제거했지만(**이미 generic**), manifest `registry`가 없으면 **glpkg의 bundled-scope-map(microwiseai)으로 폴백** → 제3자 scope는 엉뚱한 owner 그룹으로 간다.

### 3.4 반쪽수정(half-fix) 지점 — “여기만 고치면 안 따라오는 곳”
1. **skit P1만 고치면**: snapshot 주도 흐름은 `SKIT_REGISTRY`(=snapshot proxy)가 **env-최우선**이라 skit config를 덮어쓴다 → P1 config는 **standalone skit에서만** 효과. (의도대로지만 반드시 인지.)
2. **skit proxy만 고치면**: glpkg `repo-visibility/closure.ts:19`의 `REGISTRY_PROXY_URL` 폴백은 **독립** → repo-visibility/resolve-deps 경로는 여전히 owner worker.
3. **proxy만 고치고 group/host 안 고치면**: glpkg `bundled-scope-map`(microwiseai/gitlab.com)이 이름해석 폴백이라 **self-host/타 org는 여전히 막힘**.
4. **snapshot config.ts만 고치면**: standalone skit/glpkg는 안 따라옴(각자 폴백).

---

## 4. 통합 설계안 — “설치자가 한 번 지정하면 셋이 일관되게 따른다”

### (a) 단일 SSOT 위치
- **환경 레벨 SSOT = 공유 env 3종** (이름 통일):
  - `IST_REGISTRY_URL` (proxy/registry base) — 셋 공통.
  - `IST_GITLAB_HOST` (gitlab 호스트) — 셋 공통(기본 gitlab.com).
  - `IST_GITLAB_GROUP` (기본 그룹) — 셋 공통(기본 microwiseai).
  - 기존 `SKIT_REGISTRY`/`REGISTRY_PROXY_URL`/`SNAPSHOT_GITLAB_GROUP`/`GITLAB_GROUP_ID`는 **별칭(alias)으로 하위호환 유지**(기존 이름 먼저 확인 후 신규 공통 이름).
- **영속 SSOT = snapshot이 최상위 오케스트레이터**이므로 snapshot config(또는 공유 `~/.config/ist/config.json`)가 기본값을 쥐고, skit/glpkg엔 env로 주입. standalone 사용을 위해 각 도구도 자기 config 파일(skit P1 `~/.config/skit/config.json`, glpkg `~/.config/glpkg`)을 읽되 **동일 공통 env를 최우선**으로.

### (b) 전파 방향·precedence (각 도구 공통 체인)
```
per-invocation flag/옵션 (glpkg --host/--source proxy=url)   [최우선]
  → 공통 env (IST_REGISTRY_URL / IST_GITLAB_HOST / IST_GITLAB_GROUP)
    → 레거시 env alias (SKIT_REGISTRY, REGISTRY_PROXY_URL, …)
      → 도구 자체 config 파일 (~/.config/{skit,glpkg,ist})
        → built-in owner 폴백 (worker / gitlab.com / microwiseai)   [최후]
```
- 방향: **snapshot(오케스트레이터) → skit → glpkg** 로 env 주입(기존 `skit-adapter.ts:149` 패턴 확장: `IST_GITLAB_HOST`/`IST_GITLAB_GROUP`도 함께 주입, skit은 이를 glpkg에 전달).

### (c) glpkg host/proxy를 skit/snapshot이 주입하는 경로
- **proxy**: 기존 `skit→glpkg config proxy:set`(lib.ts:1082) 유지(멱등). 단 값은 공통 체인 결과.
- **host**: 현재 skit `buildKitDirective`(kit-executor.ts:48)가 host를 안 넘김 → **host 파라미터 추가**하여 `execFetchGeneric`/directive로 전달. glpkg의 `DEFAULT_HOST`/adapters는 이미 `options.host` 우선이므로(adapters.npm/adapter.ts:57, core/api/client.ts:32), skit이 host만 넘기면 됨.
- **group**: manifest `registry[scope].group` → 없으면 공통 `IST_GITLAB_GROUP` → glpkg bundled-map. (bundled-map을 최후 폴백으로 강등.)

### (d) skit P1이 이 그림에 맞물리는 방식
- P1의 `getRegistryUrl()` 체인(`SKIT_REGISTRY → ~/.config/skit → built-in`)을 **공통 체인의 skit-측 구현**으로 확장: `IST_REGISTRY_URL`(공통) 또는 `SKIT_REGISTRY`(alias) → skit config → built-in.
- P1은 **standalone skit 일반성**을 해결하고, snapshot 주도 시엔 snapshot이 주입한 env가 여전히 최우선(일관). 즉 P1은 통합 체인의 “skit 레인” 1개를 구현하는 것 — 나머지 레인(glpkg host 주입, snapshot 공통 env 통일)과 **이름·precedence만 합의**되면 자연스럽게 합쳐진다.

---

## 5. 우선순위 (반쪽수정 방지 관점)

1. **[합의 먼저] 공통 env 3종 이름 + precedence 확정** (`IST_REGISTRY_URL`/`IST_GITLAB_HOST`/`IST_GITLAB_GROUP` + 레거시 alias). — 코드 0줄, 그러나 이게 없으면 모든 후속이 반쪽.
2. **skit P1 구현** (`getRegistryUrl()` 체인 + `~/.config/skit/config.json`), 단 **공통 env alias를 함께 인식**하도록 설계 → standalone skit 일반화. (이미 결정된 DP 반영)
3. **glpkg proxy 폴백 일원화**: `repo-visibility/closure.ts:19`의 독립 폴백을 공통 env/SSOT로 흡수(반쪽수정 #2 제거).
4. **glpkg host 주입 경로**: skit `buildKitDirective`에 host 추가 + snapshot→skit `IST_GITLAB_HOST` 주입(self-host 해금, top-3 블로커 #3).
5. **group 폴백 강등**: glpkg `bundled-scope-map`(microwiseai)을 “최후 폴백”으로 문서화/격하, manifest·공통 env 우선.
6. **snapshot config.ts 통일**: `config.ts:11/17`을 공통 env 이름으로 정렬 + `skit-adapter.ts:149` 주입에 host/group 추가.

> 핵심 메시지: **1번(이름·precedence 합의)을 먼저 못 박지 않고 skit P1만 구현하면 반쪽수정**이 된다. P1은 “skit 레인” 구현으로 진행하되, env 해석에 **공통 이름 alias를 미리 포함**시켜 두면 이후 glpkg/snapshot 정렬 때 skit을 다시 안 건드려도 된다.

---

## 6. 파일:라인 인덱스 (빠른 참조)

- skit: `lib.ts:20`(proxy const), `lib.ts:79-80`(getRegistryUrl), `lib.ts:285/650/973/1161`(소비), `lib.ts:1082/1160`(glpkg bootstrap), `distkit/kit-executor.ts:48`(host 미주입).
- glpkg: `repo-visibility/closure.ts:18-21`(proxy/group 폴백), `core/config/bundled-scope-map.ts:24-29`(owner 맵), `adapters.npm/adapter.ts:57`·`core/api/client.ts:24,32`(host), `cli/commands/config.ts:95`(--host), `cli/commands/install.ts:768`(buildGroupProxyUrl).
- snapshot: `core/src/lib/config.ts:11/14/17`(proxy/license/group), `core/src/lib/skit-adapter.ts:148-149,188-221`(skit env 주입), `transitive-resolver.ts`/`access-sync.ts`/`gitlab.ts`/`package-resolver.ts`(config 소비).

---

### 후속
위 §5-1(공통 env 이름·precedence)을 먼저 결정 요청. 결정 후 skit P1을 “공통 alias 포함” 형태로 구현하면 cross-tool 반쪽수정을 피할 수 있다. 본 문서는 분석 초안이며 코드 변경·커밋 대상이 아니다.
