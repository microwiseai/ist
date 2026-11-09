# ApprovalDecision Domain

## 책임

Permission 요청에 대한 AI 기반 판단 수행.

## 핵심 개념

### Decision
```typescript
type Decision = 'approve' | 'reject' | 'escalate';
```

### DecisionContext
```typescript
interface DecisionContext {
  targetSession: string;      // 판단 대상 세션
  terminalOutput: string;     // 터미널 출력 (100줄)
  permissionRequest: {
    type: 'bash' | 'edit' | 'write' | 'read';
    target?: string;          // 명령어 또는 파일 경로
  };
}
```

### DecisionResult
```typescript
interface DecisionResult {
  decision: Decision;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
}
```

## 판단 기준

### Approve (확실히 안전)
- Read-only 명령어: ls, cat, git status, git log
- 개발 명령어: npm test, npm build, tsc
- 프로젝트 내 파일 수정

### Reject (확실히 위험)
- 파괴적 명령어: rm -rf /, sudo rm
- 시스템 파일 수정: /etc/*, /usr/*
- 위험 패턴: curl | bash, dd if=

### Escalate (불확실)
- 복잡한 작업
- 판단하기 어려운 경우
- confidence가 low인 경우

## 인터페이스

```typescript
interface ApprovalDecider {
  decide(context: DecisionContext): Promise<DecisionResult>;
}
```

## 구현 노트

- AI session이 컨텍스트를 분석하여 판단
- 판단 결과는 정해진 양식으로 출력
- 로그에 판단 이유 기록
