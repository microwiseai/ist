# SessionLifecycle Domain

## 책임

sbot 자체 session의 생명주기 관리.
매 판단 후 깨끗한 컨텍스트 유지.

## 핵심 개념

### LifecycleState
```typescript
type LifecycleState =
  | 'idle'        // 요청 대기 중
  | 'processing'  // 판단 진행 중
  | 'cleaning';   // 컨텍스트 정리 중
```

### CleanupStrategy
```typescript
type CleanupStrategy = 'clear' | 'restart';
```

## 생명주기 흐름

```
┌─────────────────────────────────────────────────────────────┐
│                    Session Lifecycle                         │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   ┌──────┐    요청 수신    ┌────────────┐                  │
│   │ idle │ ──────────────→ │ processing │                  │
│   └──────┘                 └─────┬──────┘                  │
│       ▲                          │                          │
│       │                          │ 판단 완료                 │
│       │                          ▼                          │
│       │                    ┌──────────┐                     │
│       └─────────────────── │ cleaning │                     │
│         컨텍스트 정리 완료   └──────────┘                     │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

## Cleanup 방식

### 1. Clear (/clear)
- session 유지, 대화 기록만 삭제
- 빠름
- session 재시작 불필요

```
[판단 완료] → /clear 실행 → [idle]
```

### 2. Restart (stop → start)
- session 완전 재시작
- 더 깨끗한 상태
- 시간 소요

```
[판단 완료] → stop → start → [idle]
```

## 인터페이스

```typescript
interface SessionLifecycleManager {
  getState(): LifecycleState;

  // 판단 시작 전
  beginProcessing(): Promise<void>;

  // 판단 완료 후
  cleanup(strategy: CleanupStrategy): Promise<void>;
}
```

## 자기 자신 컨트롤

sbot이 자신의 session을 컨트롤하는 방법:

```typescript
// Clear 방식
// session 내에서 /clear 명령 실행
await this.sendCommand('/clear');

// Restart 방식
// 외부 프로세스(smon)가 sbot session 재시작
await smon.restartSbotSession();
```

## 설정

```typescript
interface LifecycleConfig {
  cleanupStrategy: CleanupStrategy;  // default: 'clear'
  autoCleanup: boolean;              // default: true
}
```

## 고려사항

- /clear는 Claude Code 기능에 의존
- restart는 외부 컨트롤 필요 (smon에서 관리)
- 매 판단이 독립적으로 수행되어야 함
