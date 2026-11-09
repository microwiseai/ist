# When to Request QA Analysis

QA 분석을 요청해야 하는 타이밍 가이드.

## QA Session

```bash
# qa 세션 생성+시작 (한 커맨드). <qa-profile>은 환경에 맞는 QA 프로파일 이름으로.
isesh start qa -p <qa-profile> -w /path/to/workspace -d

# 분석 요청
imessenger send qa "Analyze <package-path>"
```

## 언제 QA 요청?

### 1. 새 패키지 생성 완료 시
Worker가 새 패키지/도구 개발을 완료하면:
```bash
imessenger send qa "Analyze <package-path>"
```

### 2. 기능 개발 완료 후
주요 기능 구현이 끝나면:
```bash
imessenger send qa "Analyze <package-path> - focus on tests"
```

### 3. PR/Merge 전
코드 병합 전 품질 체크:
```bash
imessenger send qa "Full analysis <package-path> before merge"
```

### 4. 문제 발견 시
Worker가 "test doesn't exist" 등 보고하면:
```bash
imessenger send qa "Check what's missing in <package-path>"
```

### 5. 정기 점검
주기적으로 전체 패키지 스캔:
```bash
imessenger send qa "Scan all packages under <packages-dir>"
```

## QA 리포트 활용

QA 분석 결과를 받으면:

1. **High Priority** 이슈 → Worker에게 즉시 수정 요청
2. **Medium Priority** → 다음 작업에 포함
3. **Low Priority** → 백로그에 추가

## 체크 항목

QA가 확인하는 것들:
- Tests: 테스트 파일, test script
- Docs: README, architecture/
- Build: tsconfig, dist/
- Structure: package.json 완성도
- Structure lint: 린트/정적검사 통과 (프로젝트 규약대로)

## 예시 워크플로우

```
Manager: Worker에게 새 도구 개발 요청
   ↓
Worker: [COMPLETE] 개발 완료
   ↓
Manager: QA에 분석 요청
   ↓
QA: 리포트 반환 (Score: 35/60)
   ↓
Manager: Worker에게 부족한 부분 수정 요청
   ↓
Worker: [COMPLETE] 수정 완료
   ↓
Manager: QA 재분석 → Score: 55/60 ✅
```
