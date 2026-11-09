---
description: Manager session monitoring setup
when: When starting a new manager session
---

# Manager Session Setup

## ilogsession tail - Session Logs

```bash
ilogsession tail worker-name          # Last 50 lines (default)
ilogsession tail worker-name -n 100   # Last 100 lines
ilogsession tail worker-name -r 2     # Previous run logs
ilogsession list                      # List sessions
```

## 기존 세션 재시작 시 주의 (workspace 덮어쓰기 금지)

이미 만들어진(stopped) 세션을 다시 띄울 때는 **이름만** 지정한다:

```bash
isesh start NAME -d
```

`-w`/`-p`/`--cli`는 문서상 '새 세션 생성용'이지만, **기존 세션에 넘기면 저장된 workspace/profile/CLI를 조용히 덮어쓴다**. 다른 매니저를 재시작할 때 이 플래그를 붙이면 그 세션의 workspace가 바뀌는 사고가 난다. 재시작 시에는 절대 붙이지 말 것.

경로를 정말 바꿔야 할 때만 명시적으로:

```bash
isesh set NAME workspace /path/to/new/workspace
```
