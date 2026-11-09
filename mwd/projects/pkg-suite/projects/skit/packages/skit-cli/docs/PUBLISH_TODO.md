# `skit publish`의 레거시 gitlab-publisher 의존 → glpkg로 이전 필요

> 상태: **미해결 (TODO)** · 최초 기록: 2026-06-22
> 분류: 기술부채 / 마이그레이션

## 요약

`skit publish`는 패키지 발행을 **레거시 `gitlab-publish`(gitlab-publisher)** 도구에
위임한다. 조직은 이미 `gitlab-*` 계열 도구를 **`glpkg`로 이전 완료**했으므로,
`skit publish`도 `glpkg` 기반으로 이전해야 한다. 현재는 레거시 경로 때문에 실제
발행 시 버그가 발생한다.

설치/버전조회 경로는 **이미 `glpkg`를 사용**한다 (`src/lib.ts`의
`glpkg config get`, `glpkg install`). 발행 경로만 레거시에 남아 있어 일관성이 깨져 있다.

## 현상 (코드 경로)

- `src/commands/publish.ts:70` — `spawn('gitlab-publish', ['--generic','skit.json', ...])`
  로 레거시 gitlab-publisher에 위임한다. 토큰/env를 넘기지 않는다.
- 레거시 도구 위치: `git-related/gitlab/gitlab-publisher` (전역 `gitlab-publish`가
  이 repo의 `dist/cli.js`로 심볼릭 연결됨).

## 이로 인한 실제 버그 2건

### (a) 프로젝트 탐지가 미인증 `glab` CLI에 의존 → 404
- `gitlab-publisher/src/core/project-detector.ts:67` 에서
  `glab api projects/:id -X GET` 를 호출한다.
- 이 호출만 **standalone `glab` CLI의 자체 인증**(`~/.config/glab-cli/` 또는
  `GITLAB_TOKEN` env)에 의존한다. gitlab-publisher가 `@glpkg/config`로 읽어오는
  토큰(= glpkg 토큰, 업로드/group 조회에 정상 사용됨)을 **이 단계는 사용하지 않는다.**
- `glab`이 미인증 상태면(`glab auth status` = "No token provided") `:id` placeholder가
  미인코딩 경로(`projects/<ns>/<repo>`)로 떨어져 GitLab이 **404 Project Not Found**를 반환한다.
- 토큰 자체는 유효하다. glpkg 토큰과 `~/.config/gitlab-config/token`은 동일 값이지만
  `glab`은 둘 다 보지 않는다.

### (b) generic(`skit.json`) 모드에서 `--bump` / `--git-tag` 무시
- `gitlab-publisher/src/cli.ts` 에서 `--generic` 모드는 `GenericPublisher`로 직행하며
  `versionManager`/버전 bump 로직을 건너뛴다 (bump/tag는 `package.json` 경로 전용).
- 따라서 `skit publish --bump patch`를 해도 `skit.json` 버전이 올라가지 않고,
  git commit/tag도 생성되지 않는다. 동일 버전이 generic 레지스트리에 중복 적재된다.

## 권장 해결 (정석)

`skit publish`를 **`glpkg` 기반으로 이전**하고 레거시 gitlab-publisher 의존을 제거한다.
- 조직이 이미 `gitlab-* → glpkg` 이전을 마쳤으므로 install/발행 경로가 일관되어진다.
- glpkg는 인증/레지스트리 탐지를 자체 처리하므로 위 (a) 인증 분기 문제가 사라진다.
- 버전 bump/tag 정책은 glpkg의 발행 규약에 맞춰 재정의한다.

## 현재 우회책 (이전 전까지)

레거시 경로를 그대로 쓰되 다음을 수동으로 보완한다:

```bash
# 1) skit.json version 수동 bump (generic 모드가 --bump를 무시하므로)
# 2) glpkg 토큰을 GITLAB_TOKEN으로 주입 (glab이 인증되도록)
GITLAB_TOKEN=$(glpkg config get) skit publish
# 3) generic 모드는 git tag/push를 안 하므로 수동으로
git push origin <branch>
git tag v<version> && git push origin v<version>
```

> 실제 적용 사례: 2026-06-22 `@ist/converter-kit` 0.1.1 을 위 방식으로 발행함.

## 참고: 레거시 도구 자체 패치안 (비권장)

gitlab-publisher를 직접 고치는 방법도 있으나 **레거시이므로 권장하지 않는다**
(이전이 정석). 기록만 남긴다:
- **A.** `project-detector.ts`에서 `glab` 제거 → git remote(`remote.origin.url`)를
  파싱(ssh `git@host:ns/repo.git`, `ssh://`, https±creds)하고
  `fetch('/api/v4/projects/' + encodeURIComponent(path), { 'PRIVATE-TOKEN': token })`로
  대체 → group/upload와 토큰 단일화.
- **B.** generic 모드에서 `--bump` 시 `skit.json` version을 bump·저장하고
  commit/tag/push를 수행하도록 보완.
- 두 방안 모두 검증은 가능했으나, `dist/` 재빌드 = 전역 `gitlab-publish` 즉시 교체라
  영향범위가 크다. 근본적으로는 glpkg 이전이 옳다.
