# sbot Domains

## 개요

sbot은 AI session 기반 permission auto-approver.
smon의 SessionStrategy 구현체로서 동작하며, 자체 session lifecycle을 관리.

## Domain Map

```
┌─────────────────────────────────────────────────────────────┐
│                         sbot                                 │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  ┌─────────────────┐    ┌─────────────────┐                │
│  │ ApprovalDecision│───→│   ActionExec    │                │
│  │   (핵심 판단)    │    │  (액션 실행)    │                │
│  └────────┬────────┘    └─────────────────┘                │
│           │                                                 │
│           ▼                                                 │
│  ┌─────────────────┐                                       │
│  │ SessionLifecycle│                                       │
│  │ (세션 생명주기)  │                                       │
│  └─────────────────┘                                       │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## Domains

### 1. ApprovalDecision
**책임:** Permission 요청에 대한 AI 판단

- 컨텍스트 분석
- approve/reject/escalate 결정
- 판단 로그 기록

→ [approval-decision.md](./approval-decision.md)

### 2. ActionExec
**책임:** 결정에 따른 액션 실행

- approve → target session에 Enter 전송
- reject → target session에 'n' 전송
- escalate → manager에 알림 (의견 없이)

→ [action-exec.md](./action-exec.md)

### 3. SessionLifecycle
**책임:** sbot 자체 session의 생명주기 관리

- 매 판단 후 컨텍스트 정리 (clear 또는 stop→start)
- 깨끗한 상태에서 다음 요청 처리
- 자기 자신 session 컨트롤

→ [session-lifecycle.md](./session-lifecycle.md)

## 외부 의존성

| 의존 대상 | 용도 |
|-----------|------|
| smon | SessionStrategy 인터페이스 제공 |
| tmux | 세션 조작 (send-keys, kill, start) |
| imessenger | manager 알림 |

## 흐름

```
1. smon에서 permission 감지
2. smon이 SessionStrategy.decide() 호출
3. sbot session에 컨텍스트 전달
4. [ApprovalDecision] AI 판단
5. [ActionExec] 결정 실행
6. [SessionLifecycle] 컨텍스트 정리
7. 결과 반환
```
