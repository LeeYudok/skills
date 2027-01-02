#!/usr/bin/env bash
# 스킬별 테스트 러너 (#78) — 스킬마다 따로 돌린다.
#   tests/test_*.py 가 있으면 unittest 로 돌린다.
#   go/go.mod 가 있으면 그 폴더에서 go test ./... 를 돌린다 (#331). go 가 없으면 건너뛰었다고 알린다.
# 원천: skills/* (평탄화, #272).
# doksam-skills 의 scripts/run_tests.sh 구조를 이 레포 경로에 맞춘 것. 새 스킬을 추가해도 이 파일은 그대로 둔다.
#   scripts/run-skill-tests.sh            전부
#   scripts/run-skill-tests.sh dok3-pg dok3-docs-sync   이름으로 고르기
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PY="${PYTHON:-python3}"
# 바이트코드를 남기지 않는다 — presets 는 find 로 복사되므로 __pycache__ 가 설치 산출물에 섞인다
export PYTHONDONTWRITEBYTECODE=1
failed=0 ran=0 skipped=0

skills=()
for d in "$REPO_ROOT"/skills/*/; do
  name="$(basename "$d")"
  if [[ $# -gt 0 ]]; then
    keep=0; for want in "$@"; do [[ "$want" == "$name" ]] && keep=1; done
    [[ $keep -eq 1 ]] || continue
  fi
  skills+=("${d%/}")
done

for skill in "${skills[@]+"${skills[@]}"}"; do
  name="$(basename "$skill")"
  # 테스트 파일이 없는 스킬은 건너뛴다 — unittest discover 는 0건을 실패(exit 5)로 본다
  has_py=0; has_ts=0; has_go=0
  compgen -G "$skill/tests/test_*.py" >/dev/null && has_py=1
  compgen -G "$skill/tests/*.test.ts" >/dev/null && has_ts=1
  [[ -f "$skill/go/go.mod" ]] && has_go=1
  [[ $has_py -eq 1 || $has_ts -eq 1 || $has_go -eq 1 ]] || continue
  echo "=== $name"
  ok=1
  if [[ $has_py -eq 1 ]]; then
    (cd "$REPO_ROOT" && "$PY" -m unittest discover -s "$skill/tests/" -t "$skill/tests/") || ok=0
  fi
  if [[ $has_ts -eq 1 ]]; then
    (cd "$REPO_ROOT" && bun test "$skill/tests") || ok=0
  fi
  if [[ $has_go -eq 1 ]]; then
    if command -v go >/dev/null 2>&1; then
      (cd "$skill/go" && GOTOOLCHAIN=local GOWORK=off CGO_ENABLED=0 go test ./...) || ok=0
    else
      echo "--- skip go: $name (go 가 PATH 에 없다)" >&2
      skipped=$((skipped + 1))
    fi
  fi
  ran=$((ran + 1))
  if [[ $ok -eq 1 ]]; then
    echo "--- ok: $name"
  else
    echo "--- FAIL: $name" >&2
    failed=$((failed + 1))
  fi
done

echo "skills tested: $ran, failed: $failed, go skipped: $skipped"
[[ $failed -eq 0 ]]
