# ADR-001: inheritedPrompts 배열로 상속 prompt 분리

## Status

Superseded (2026-09) — profile inheritance and `inheritedPrompts` were retired
(inherit-retire P3/P4). Profiles are self-contained; see `../overview.md`.

## Context

Profile inheritance 기능 구현 시, 부모 프로필의 systemPrompt를 어떻게 자식에게 전달할지 결정해야 했습니다.

### 기존 고려 방안: Concatenation

```typescript
// 부모와 자식 prompt를 단순 병합
systemPrompt = parentPrompt + '\n\n' + childPrompt;
```

**문제점:**

1. **출처 불명확**: 병합된 문자열에서 어느 부분이 어디서 온 것인지 알 수 없음
2. **디버깅 어려움**: 상속 체인이 길어지면 prompt 추적 불가능
3. **유연성 부족**: consumer가 prompt를 다르게 조합하고 싶을 때 불가능
4. **구분자 문제**: 어떤 구분자를 쓸지, prompt에 이미 해당 구분자가 있으면?

## Decision

`inheritedPrompts` 배열로 상속받은 prompt를 분리 저장합니다.

```typescript
interface Profile {
  systemPrompt?: string;  // 현재 프로필의 고유 prompt (변경 없음)
  inheritedPrompts?: Array<{
    from: string;   // 출처 프로필 이름
    prompt: string; // prompt 내용
  }>;
}
```

### 핵심 원칙

1. **자식의 systemPrompt는 그대로 유지** - 병합하지 않음
2. **inheritedPrompts는 순서 보장** - base ancestor → direct parent
3. **출처 명시** - 각 prompt가 어디서 왔는지 추적 가능

## Consequences

### Advantages

1. **명확한 출처 추적**: 각 prompt의 출처를 정확히 알 수 있음
2. **Consumer 자율성**: prompt 조합 방식을 consumer가 결정
   ```typescript
   // 원하는 방식으로 조합 가능
   const fullPrompt = [
     ...profile.inheritedPrompts?.map(p => p.prompt) ?? [],
     profile.systemPrompt
   ].join('\n\n---\n\n');
   ```
3. **디버깅 용이**: 상속 체인 전체를 한눈에 파악
4. **호환성**: 기존 systemPrompt 사용 코드에 영향 없음

### Disadvantages

1. **Consumer 책임 증가**: prompt 병합 로직을 직접 구현해야 함
2. **데이터 크기**: 병합보다 약간 더 큰 구조

### Trade-off 결정

Consumer에게 약간의 책임을 넘기더라도, **명확한 데이터 구조**와 **유연성**이 더 중요하다고 판단했습니다.

## Implementation

```typescript
// FileSystemRegistry.ts - resolveInheritance()

private resolveInheritance(profile: Profile, visited: Set<string>): Profile {
  const parentName = profile.profileInherits;
  if (!parentName) return profile;

  // Circular check
  if (visited.has(parentName)) {
    throw new Error(`Circular profile inheritance detected`);
  }
  visited.add(parentName);

  // Recursive resolve
  const parent = this.loadRawProfile(parentName);
  const resolvedParent = this.resolveInheritance(parent, visited);

  // Build inheritedPrompts array
  const inheritedPrompts = [];

  // 1. Add ancestor prompts from resolved parent
  if (resolvedParent.inheritedPrompts) {
    inheritedPrompts.push(...resolvedParent.inheritedPrompts);
  }

  // 2. Add parent's own prompt
  if (parent.systemPrompt) {
    inheritedPrompts.push({
      from: parent.name,
      prompt: parent.systemPrompt
    });
  }

  return {
    ...profile,
    inheritedPrompts: inheritedPrompts.length > 0 ? inheritedPrompts : undefined
  };
}
```

## References

- [Profile Inheritance Overview](../overview.md)
- Test cases: `src/registry/profileInheritance.test.ts`
