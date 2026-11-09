---
description: Worker 활용 전략 가이드 - 다양한 상황별 워커 운용 패턴
when: When planning how to use workers for a task
---

# Worker 활용 전략

## 1. Multi-Worker Brainstorm (다중 관점 아이디어)

어려운 문제에 여러 워커가 독립적으로 아이디어를 제시하고, 매니저가 종합.

**언제:** 설계 결정, 버그 원인 분석, 최적화 방안 등 정답이 불명확할 때

```bash
# 워커 3개에게 같은 문제를 다른 관점으로 분석 요청
imessenger send MGR-w1 "이 문제의 원인을 분석하고 해결방안 3가지 제시해. 관점: 성능"
imessenger send MGR-w2 "이 문제의 원인을 분석하고 해결방안 3가지 제시해. 관점: 아키텍처"
imessenger send MGR-w3 "이 문제의 원인을 분석하고 해결방안 3가지 제시해. 관점: 사용자 경험"
```

**매니저 역할:** 각 워커 결과를 종합해서 최선의 방안을 선택하거나 조합

## 2. Parallel Implementation (병렬 구현)

서로 독립적인 모듈/파일을 워커별로 분담.

**언제:** 여러 파일/모듈을 동시에 수정해야 할 때

```bash
imessenger send MGR-frontend "src/components/ 아래 UI 컴포넌트 구현"
imessenger send MGR-backend "src/api/ 아래 API 엔드포인트 구현"
imessenger send MGR-test "tests/ 아래 테스트 케이스 작성"
```

**주의:** 같은 파일을 여러 워커가 동시에 수정하지 않도록 분배

## 3. Implement + Review (구현 + 리뷰)

한 워커가 구현하고, 다른 워커가 리뷰.

**언제:** 코드 품질이 중요할 때, 복잡한 로직일 때

```bash
# 1단계: 구현
imessenger send MGR-impl "기능 구현해줘"

# 2단계: 리뷰 (구현 완료 후)
imessenger send MGR-review "MGR-impl이 작업한 내용 리뷰해줘. 코드 품질, 엣지케이스, 성능 확인"
```

## 4. Spike + Implement (탐색 + 구현)

먼저 한 워커가 탐색/조사하고, 결과를 바탕으로 다른 워커가 구현.

**언제:** 새로운 라이브러리, API, 패턴을 처음 사용할 때

```bash
# 1단계: 탐색
imessenger send MGR-spike "이 라이브러리 사용법 조사하고 간단한 PoC 만들어봐"

# 2단계: 결과 전달 후 본 구현
imessenger send MGR-impl "MGR-spike 조사 결과를 바탕으로 본 구현 진행해"
```

## 5. 전략 선택 가이드

| 상황 | 추천 전략 |
|------|----------|
| 정답이 불명확한 문제 | Multi-Worker Brainstorm |
| 독립적인 여러 작업 | Parallel Implementation |
| 품질이 중요한 작업 | Implement + Review |
| 새로운 기술/라이브러리 | Spike + Implement |
| 단순 작업 | 워커 1개로 충분 |
