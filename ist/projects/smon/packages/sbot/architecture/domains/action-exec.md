# ActionExec Domain

## 책임

ApprovalDecision의 결정을 실제 액션으로 실행.

sctl CLI 기능 내재화.

## 핵심 개념

### Action
```typescript
type Action =
  | { type: 'approve'; session: string }
  | { type: 'reject'; session: string }
  | { type: 'escalate'; manager: string; targetSession: string };
```

## 액션별 동작

### approve
```bash
# target session에 Enter 전송
tmux send-keys -t <session> Enter
```

### reject
```bash
# target session에 'n' 전송
tmux send-keys -t <session> n
```

### escalate
```bash
# manager에 알림 (의견 없이, 상태만)
imessenger send <manager> "[WAITING] <targetSession>"
```

## 인터페이스

```typescript
interface ActionExecutor {
  execute(action: Action): Promise<ActionResult>;
}

interface ActionResult {
  success: boolean;
  error?: string;
}
```

## 내재화된 CLI 기능

기존 sctl의 기능을 sbot 내부에 구현:

| sctl 명령어 | 내재화된 함수 |
|-------------|---------------|
| sctl approve | ActionExecutor.execute({ type: 'approve', ... }) |
| sctl reject | ActionExecutor.execute({ type: 'reject', ... }) |
| sctl notify | ActionExecutor.execute({ type: 'escalate', ... }) |

## 제약사항

- sbot은 정해진 액션만 수행 가능
- 임의의 메시지 전송 불가
- manager에게 의견 전달 불가 (상태만)
