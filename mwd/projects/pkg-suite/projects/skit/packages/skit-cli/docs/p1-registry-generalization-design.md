# P1 설계 — 기본 Proxy URL 탈-소유자화 (`getRegistryUrl()` 일반화)

> 상태: **구현됨 (IMPLEMENTED)** — 브랜치 `feat/registry-generalization-p1` (커밋 전, 리뷰 대기). 결정사항 §8 확정 반영.
> 목표: `getRegistryUrl()`을 해석 체인으로 일반화하되 microwiseai 기존 동작 **100% 하위호환**.
> 범위: `@microwiseai/skit` (`packages/skit-cli`). 구현 위치: `src/lib.ts`(`REGISTRY_PROXY_URL` 상수 + `getRegistryUrl()` 체인 + `isValidRegistryUrl`), 신규 `src/utils/skit-config.ts`(config 로더).
> 결정 반영: DP1/2=최소(`registryUrl` 단일), DP3=fail-soft, DP4=glpkg bootstrap 멱등 유지, DP5=독립 `~/.config/skit/`, DP6=`SKIT_REGISTRY` 유지. 추가(cross-tool): 공통 env `IST_REGISTRY_URL`을 최우선 레이어로 선반영(별칭 호환).

---

## 0. 핵심 발견: manifest proxy는 "kit 자기 자신"을 못 구함 (chicken-and-egg)

`--source proxy` 경로에서 **버전 해석(`src/lib.ts:285` → `fetchVersionMetadata`)과 tarball 다운로드(`src/lib.ts:650` `downloadTarballViaProxy`)는 manifest 파싱(`parseSkitManifest`)보다 먼저** 실행된다 — manifest는 다운로드할 tarball 안에 들어 있기 때문이다.

실행 흐름:
```
installSkit
  └─ downloadKitViaExecutor        (프록시 버전해석 + tarball 다운로드)  ← manifest 아직 없음
  └─ parseSkitManifest             (여기서야 skit.json 파싱)
  └─ installNpmDeps                (전이 npm-deps 설치)                 ← manifest 있음
```

**결론:** kit 작성자의 manifest 필드는 **그 kit 자신의 프록시 다운로드/버전해석에 절대 영향 줄 수 없다.** manifest 기반 proxy 기본값은 오직 *다운로드 후* 전이 의존성(`installNpmDeps`, `src/lib.ts:973`)에만 의미가 있다.

→ 따라서 **"설치자 환경(env/config)" 레이어와 "작성자(manifest)" 레이어를 분리**하고, 다운로드/버전해석에 쓰이는 `getRegistryUrl()`은 **설치자 레이어만** 참조하도록 설계한다.

---

## 1. 해석 체인 (precedence)

### 레이어 A — `getRegistryUrl()` (설치자 환경 전용, manifest 없음) — **구현됨**
1. **`IST_REGISTRY_URL` env** — *설치자*, cross-tool 공통 override. **최우선** (cross-tool 정렬 대비 선반영).
2. **`SKIT_REGISTRY` env** — *설치자*, 레거시 alias (기존 동작 보존).
3. **skit config 파일 `registryUrl`** — *설치자*, 영속 기본값 (`~/.config/skit/config.json`, 신규 `src/utils/skit-config.ts`).
4. **built-in `REGISTRY_PROXY_URL`** — *skit 배포 기본값*(microwiseai). **최후 폴백**.

각 레이어는 **fail-soft**: 빈/공백 값은 skip, `https?://` 아닌 값은 경고 1줄 후 skip하여 다음 레이어로. 아무것도 없으면 built-in 반환(§5).

### 레이어 B — 전이 npm-dep 프록시 해석 (`installNpmDeps`, manifest 있음)
베이스 = 레이어 A 결과. 그 위에 override:
4. **manifest `registry[scope].url`** — *작성자*, scope별 (기존, `src/types/skit.ts:160`).
5. **(신규·선택) manifest `glpkg.registry`** — *작성자*, kit-전역 기본.

### 순서 근거
- `env > config > built-in` = "명시적 일회성 > 영속 사용자설정 > 배포기본".
- 설치자(env/config)가 작성자(manifest)보다 **상위**인 이유:
  - (a) §0의 chicken-and-egg로 작성자는 자기 kit 다운로드에 끼어들 수 없다.
  - (b) **신뢰 경계** — *설치하는 사람*이 자기 환경의 트래픽 목적지를 최종 결정해야 한다. 작성자 manifest가 설치자 프록시를 임의로 바꾸면 SSRF/유출 위험. manifest는 "전이 deps를 어디서 받을지" 힌트로만 사용.

---

## 2. config 파일 스키마

- **경로 (XDG 준수):** `$XDG_CONFIG_HOME/skit/config.json`, 미설정 시 `~/.config/skit/config.json`.
  (glpkg 토큰이 `~/.config/glpkg/`에 사는 것과 일관.)
- **필드:**
  - `registryUrl: string` — 기본 프록시 (레이어 A-2).
  - *(선택·결정포인트 #2)* `scopeRegistries?: Record<string, string>` — 설치자 측 scope별 override.
- **예시:**
```json
{
  "registryUrl": "https://proxy.acme.dev",
  "scopeRegistries": { "@acme": "https://proxy.acme.dev" }
}
```
- **읽기 방식:** `getRegistryUrl()`은 동기 함수 → `readFileSync` + 모듈 레벨 1회 캐시(env처럼 프로세스 생애 고정). 파일 없음 / 깨진 JSON → 조용히 무시하고 다음 레이어로 폴백(안전).

---

## 3. manifest "기본 proxy" 필드 (신규, 선택)

- **위치/이름:** 기존 `glpkg` 블록 안에 **`glpkg.registry: string`** (skit.json). `glpkg.group` / `glpkg.policy`와 같은 네임스페이스라 자연스럽고 glpkg 관례와 일치.
- **우선순위 (레이어 B 내부):** `registry[scope].url`(scope별, 더 구체적) **>** `glpkg.registry`(kit-전역) **>** 레이어 A 결과.
- **한계 명시:** §0대로 "자기 kit의 프록시 다운로드"엔 무효, 오직 전이 npm-deps에만 적용.
- **권고:** P1 1차 구현에선 **생략 가능** — 레이어 A(env/config)만으로 top-3 블로커 대부분 해소됨. (결정포인트 #1)

---

## 4. 영향 받는 소비 지점 (file:line) + 체인 교체 시 동작 변화

| 소비 지점 | 역할 | 교체 후 동작 |
|---|---|---|
| `src/lib.ts:285` `versionEndpointCandidates` | `--source proxy` 버전(`latest`/range) 해석 | 레이어 A 결과 사용. env/config 있으면 그쪽 프록시 F1 엔드포인트로. 없으면 불변. |
| `src/lib.ts:650` `downloadTarballViaProxy` | 프록시 tarball 다운로드 URL | 동일(레이어 A). |
| `src/lib.ts:973` `installNpmDeps` 프록시 배치 | 전이 npm-deps `.npmrc` registry | 베이스=레이어 A. 여기서만 레이어 B(manifest override) 추가 적용 가능(이미 `registry` 매핑 인자 수신). |
| `src/lib.ts:1161` `ensureGlpkgBootstrap` 기본 인자 | glpkg proxy 설정 부트스트랩 | 레이어 A 결과를 glpkg에 set (§6 참조). |

> 4곳 모두 `getRegistryUrl()` **한 곳만** 고치면 일괄 반영. `REGISTRY_PROXY_URL` 상수는 폴백으로 **유지**.

---

## 5. 하위호환 보장 (microwiseai 무변화 증명)

- **현재:** `getRegistryUrl() = SKIT_REGISTRY || REGISTRY_PROXY_URL`.
- **신규:** `SKIT_REGISTRY → config.registryUrl → REGISTRY_PROXY_URL`.
- 새 레이어(config)는 `~/.config/skit/config.json`이 **존재할 때만** 개입한다. 현 microwiseai 사용자 중 이 파일을 가진 사람은 없음 → config 레이어는 항상 건너뜀 → 식은 사실상 `SKIT_REGISTRY || REGISTRY_PROXY_URL`로 **동일**.
- ∴ 설정하지 않은 기존 사용자 동작 **100% 불변**. (테스트로 "파일 없음 → `REGISTRY_PROXY_URL`" 고정.)

---

## 6. glpkg bootstrap (`ensureGlpkgBootstrap`) 안전 처리

**문제:** `ensureGlpkgBootstrap`(`src/lib.ts:1160`)이 clean box에서 `glpkg config proxy:set <url>` + `proxy:enable`을 실행 → **사용자의 glpkg 전역 설정을 영속 변경**(skit 외 glpkg 사용에도 영향). 현재 그 url은 소유자 worker.

**설계:**
- 체인 결과를 그대로 set하므로, 설치자가 env/config를 줬다면 **그들 프록시**가 설정됨(의도대로). 안 줬으면 built-in(기존과 동일).
- **안전장치 (결정포인트 #4):**
  - **(a) 현상 유지 + 멱등:** `planGlpkgBootstrap`(`src/lib.ts:1082`)은 이미 "현재 glpkg proxy URL과 다를 때만 set, 미enable일 때만 enable"로 멱등 → 과다쓰기 없음.
  - **(b) 더 안전:** 전역 `proxy:set` 대신 per-invocation 주입(glpkg가 `--source proxy=<url>` 또는 env 지원 시)으로 전환해 사용자 전역 설정을 **건드리지 않기**. glpkg API 의존 → 별도 확인 필요.
  - **(c) 최소(비권장):** bootstrap 전 현재 glpkg proxy를 기억했다가 복원(침습적).
- **권장:** (a) 유지(이미 멱등) + 문서화. (b)는 glpkg 지원 여부 확인 후 후속.

---

## 7. 엣지 / 리스크 + 테스트 전략

### 엣지 / 리스크
- **설정 충돌:** env와 config 동시 존재 → env 우선(명시). 로그로 `using SKIT_REGISTRY (overrides config)` 1줄.
- **잘못된 URL:** config의 `registryUrl`이 스킴 없음/깨짐 → 경미 검증(`https?://`) 후 불량이면 경고+다음 레이어 폴백. (fail-soft vs fail-loud — 결정포인트 #3)
- **per-scope vs 전역 상호작용:** 레이어 B에서 `registry[scope].url`(scope별) > `glpkg.registry`(전역) > 레이어 A. npmjs-native scope(`@glpkg`, `src/lib.ts:170`)는 항상 npmjs로 빠지는 carve-out이 상위 — 프록시 레이어보다 먼저 분기(`installNpmDeps` 기존 로직 유지).
- **캐시:** config를 모듈 레벨 1회 캐시 → 테스트에서 `vi.resetModules` 필요(기존 env 테스트 패턴, `src/__tests__/lib.test.ts`의 `getRegistryUrl` describe 참고).

### 테스트 전략
1. 파일 없음 → `REGISTRY_PROXY_URL` (backcompat 고정).
2. config만 있음 → `config.registryUrl`.
3. env + config → env 우선.
4. 깨진 JSON / 없는 필드 → 폴백.
5. `XDG_CONFIG_HOME` 설정/미설정 경로 해석.
6. `installNpmDeps` 레이어 B: manifest `registry[scope].url`이 레이어 A를 per-scope override 하는지.
7. `ensureGlpkgBootstrap` 멱등: 체인 결과와 현재 glpkg proxy 같으면 no-op.

---

## 8. 결정 포인트 — **확정 (RESOLVED)**

1. **manifest `glpkg.registry`(kit-전역 기본 proxy)** — ❌ **후속**(이번 미포함). §0 한계로 전이 deps에만 유효.
2. **config `scopeRegistries`(scope별 override)** — ❌ **후속**. 이번엔 `registryUrl` **단일만**.
3. **잘못된 URL 처리** — ✅ **fail-soft**(경고 1줄 + 다음 레이어 폴백, 중단 없음). `isValidRegistryUrl`=`/^https?:\/\//i`.
4. **glpkg bootstrap** — ✅ **(a) 현 멱등 유지**. 값만 새 체인 결과 사용, 별도 변경 없음(`ensureGlpkgBootstrap` 기본 인자 `getRegistryUrl()` 자동 반영).
5. **config 경로** — ✅ **독립 `~/.config/skit/config.json`** (XDG: `$XDG_CONFIG_HOME/skit/config.json`).
6. **env 이름** — ✅ **`SKIT_REGISTRY` 유지** + cross-tool 공통 **`IST_REGISTRY_URL`** 최우선 추가(별칭 호환). `SKIT_REGISTRY_URL` 별칭은 두지 않음.

---

## 9. 구현 요약 (실제 반영)

- `src/lib.ts`: `getRegistryUrl()`를 4-레이어 fail-soft 체인으로 교체 + `isValidRegistryUrl()` 추가. `REGISTRY_PROXY_URL` 상수는 폴백으로 유지(주석 갱신). 소비 4곳(버전해석/프록시tarball/npm-deps프록시/glpkg bootstrap 기본인자)은 `getRegistryUrl()` 단일 교체로 자동 반영.
- `src/utils/skit-config.ts` (신규): `getSkitConfigPath`(XDG), `readSkitConfig`(파싱·malformed→{}+경고), `loadSkitConfig`(1회 캐시), `resetSkitConfigCache`(테스트 seam).
- 테스트: `src/__tests__/lib.test.ts`의 getRegistryUrl describe를 체인 전수(a~d3, 우선순위, 레거시 alias, 빈값 skip)로 확장 + `src/utils/skit-config.test.ts` 신규(경로 XDG/누락/malformed/캐시).
- 하위호환: env·config 모두 없으면 `REGISTRY_PROXY_URL` → microwiseai 무변화(테스트 (a)로 고정).

### 범위 밖 (후속)
`IST_GITLAB_HOST`/`IST_GITLAB_GROUP`, glpkg/snapshot 정렬, manifest `glpkg.registry`, config `scopeRegistries`.
