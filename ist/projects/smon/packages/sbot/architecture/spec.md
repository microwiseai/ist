# smon Approval Strategy 설계

## 개요

smon에 DIP 적용하여 approval 방식을 플러그인화.

## ApprovalStrategy Interface

```typescript
interface ApprovalStrategy {
  /**
   * permission 요청에 대한 결정
   * @param context - 터미널 출력 컨텍스트
   * @param request - 감지된 permission 요청
   * @returns 결정 (approve/reject/escalate)
   */
  decide(context: string, request: PermissionRequest): Promise<Decision>;
}

type Decision = 'approve' | 'reject' | 'escalate';
```

## 구현체

### 1. DeterministicStrategy (default)

현재 smon 로직:
- SAFE_PATTERNS → approve
- DANGEROUS_PATTERNS → reject
- 그 외 → escalate

```typescript
class DeterministicStrategy implements ApprovalStrategy {
  async decide(context: string, request: PermissionRequest): Promise<Decision> {
    // 현재 safety.ts 로직
  }
}
```

### 2. SessionStrategy (sbot)

AI session에 판단 위임:
- session에 컨텍스트 전송
- session의 응답(approve/reject/escalate) 대기
- 결과 반환

```typescript
class SessionStrategy implements ApprovalStrategy {
  constructor(private sessionName: string) {}

  async decide(context: string, request: PermissionRequest): Promise<Decision> {
    // 1. session에 메시지 전송
    // 2. session 응답 대기
    // 3. 결과 파싱 후 반환
  }
}
```

## 사용법

```bash
# deterministic (default, 현재 smon)
smon watch worker-1

# session 기반 (sbot)
smon watch worker-1 --strategy session --session sbot-approver
```

## Session 요구사항

SessionStrategy 사용 시, approver session이 해야 할 행동:

1. 메시지 수신 (permission 컨텍스트)
2. 판단
3. 응답: `[DECISION] approve` / `[DECISION] reject` / `[DECISION] escalate`

## 파일 구조

```
smon/
├── src/
│   ├── index.ts
│   ├── watcher.ts
│   ├── strategies/
│   │   ├── index.ts              # ApprovalStrategy interface
│   │   ├── deterministic.ts      # DeterministicStrategy
│   │   └── session.ts            # SessionStrategy
│   └── ...
└── package.json
```
