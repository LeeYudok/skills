#!/usr/bin/env bash
# 스킬 발동 평가 — skills/<스킬>/tests/triggers.json 의 질의를 Claude Code 헤드리스로 돌려
# 그 스킬이 켜졌는지 센다 (#335). 질의 하나에 첫 응답 한 턴만 보고, 첫 Skill 호출이 그 스킬이면 켜진 것이다.
#
# 경쟁 스킬이 있는 상태로 잰다. 임시 프로젝트의 .claude/skills 에 skills.yaml 의 common 그룹
# 스킬(과 평가 대상)을 걸어 둔다. 사용자 전역 스킬(~/.claude/skills)도 함께 읽힌다.
# 같은 이름이면 전역 스킬이 프로젝트 스킬을 가린다(2026-12-17 실측). 전역 설치본이 이 리포의
# 평가 대상과 다른 파일이면 엉뚱한 판을 재게 되므로 멈춘다. 그 리포 작업 폴더에서 돌리면 같은 파일이다.
# 모델을 부르므로 비용과 시간이 든다. CI 에서는 돌리지 않는다. CI 는 스텁으로 집계만 본다(tests/test_trigger_eval.sh).
#
#   scripts/run-trigger-eval.sh dok3-writer-kr
#   scripts/run-trigger-eval.sh dok3-writer-kr --runs 3 --model sonnet --jobs 4
#   CLAUDE_BIN=/경로/claude scripts/run-trigger-eval.sh <스킬>   # 테스트는 스텁을 쓴다
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLAUDE_BIN="${CLAUDE_BIN:-claude}"

usage() {
  cat <<'USAGE'
사용법: scripts/run-trigger-eval.sh <스킬> [--runs N] [--model M] [--jobs J] [--out DIR]

  --runs N   질의마다 돌릴 횟수 (기본 2)
  --model M  모델 (기본 opus)
  --jobs J   동시에 돌릴 수 (기본 4)
  --out DIR  질의별 원본 응답(stream-json)을 남길 폴더 (기본: 임시 폴더, 끝나면 지운다)

결과: 질의·회차마다 한 줄(판정, 켜진 스킬, 질의)과 집계.
  hit   켜져야 할 질의에서 켜졌다      miss  켜져야 할 질의에서 안 켜졌다
  ok    켜지면 안 될 질의에서 안 켜졌다  false 켜지면 안 될 질의에서 켜졌다
  error claude 실행이 끝나지 않았다(--out 폴더의 .err 를 본다). 정확도에서 뺀다
종료 코드: 0 평가를 마쳤다(정확도와 무관), 2 실행할 수 없다(전역 설치본이 다른 판을 가리킬 때 포함)
USAGE
}

# 내부 호출: 질의 하나를 한 번 돌린다. xargs 가 병렬로 부른다.
if [[ "${1:-}" == "--one" ]]; then
  shift
  proj="$1" out="$2" skill="$3" model="$4" idx="$5" run="$6" expect="$7" query="$8"
  log="$out/$idx-$run.jsonl"
  (cd "$proj" && "$CLAUDE_BIN" -p --model "$model" --no-session-persistence --strict-mcp-config \
    --tools "Skill" --allowedTools "Skill" --max-turns 1 \
    --output-format stream-json --verbose -- "$query") >"$log" 2>"$log.err"
  first="$(python3 - "$log" <<'PY'
import json, sys
first, done = "-", False
for line in open(sys.argv[1], encoding="utf-8"):
    try:
        d = json.loads(line)
    except ValueError:
        continue
    if d.get("type") == "result":
        done = True
    if d.get("type") != "assistant" or first != "-":
        continue
    for c in d.get("message", {}).get("content", []):
        if c.get("type") == "tool_use" and c.get("name") == "Skill":
            first = c.get("input", {}).get("skill", "?")
            break
# result 줄이 없으면 실행이 끝나지 않은 것이다. 안 켜진 것으로 세지 않는다.
print(first if done else "!")
PY
)"
  if [[ "$first" == "!" ]]; then
    verdict=error
  elif [[ "$expect" == "true" ]]; then
    [[ "$first" == "$skill" ]] && verdict=hit || verdict=miss
  else
    [[ "$first" == "$skill" ]] && verdict=false || verdict=ok
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$idx" "$run" "$verdict" "$first" "$query"
  exit 0
fi

SKILL="" RUNS=2 MODEL=opus JOBS=4 OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runs)  RUNS="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --jobs)  JOBS="${2:-}"; shift 2 ;;
    --out)   OUT="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "오류: 알 수 없는 옵션 '$1'" >&2; usage >&2; exit 2 ;;
    *)  SKILL="$1"; shift ;;
  esac
done

if [[ -z "$SKILL" ]]; then
  usage >&2
  exit 2
fi
TRIGGERS="$REPO_ROOT/skills/$SKILL/tests/triggers.json"
if [[ ! -f "$TRIGGERS" ]]; then
  echo "오류: $SKILL 에 tests/triggers.json 이 없다" >&2
  exit 2
fi
for n in "$RUNS" "$JOBS"; do
  if ! [[ "$n" =~ ^[1-9][0-9]*$ ]]; then
    echo "오류: --runs·--jobs 는 1 이상의 정수다 — $n" >&2
    exit 2
  fi
done
if ! command -v "$CLAUDE_BIN" >/dev/null 2>&1; then
  echo "오류: claude CLI 가 없다 — CLAUDE_BIN 으로 지정한다" >&2
  exit 2
fi

real_dir() { (cd "$1" 2>/dev/null && pwd -P); }
global="$HOME/.claude/skills/$SKILL"
if [[ -e "$global" && "$(real_dir "$global")" != "$(real_dir "$REPO_ROOT/skills/$SKILL")" ]]; then
  echo "오류: 전역 설치본이 평가 대상을 가린다 — $global -> $(real_dir "$global")" >&2
  echo "      이 리포($REPO_ROOT)의 판을 재려면 전역 링크가 같은 리포를 가리키는 작업 폴더에서 돌린다" >&2
  exit 2
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/trigger-eval.XXXXXX")"
trap 'rm -rf "$work"' EXIT
proj="$work/project"
mkdir -p "$proj/.claude/skills"
if [[ -z "$OUT" ]]; then
  OUT="$work/runs"
fi
mkdir -p "$OUT"

# 경쟁 스킬: skills.yaml 의 common 그룹과 평가 대상
python3 - "$REPO_ROOT/skills.yaml" "$SKILL" <<'PY' | while IFS= read -r s; do
import sys
names, cur = [], None
for ln in open(sys.argv[1], encoding="utf-8"):
    ln = ln.split("#", 1)[0].rstrip()
    if not ln:
        continue
    if not ln.startswith(" ") and ln.endswith(":"):
        cur = ln[:-1].strip()
    elif ln.lstrip().startswith("- ") and cur == "common":
        names.append(ln.lstrip()[2:].strip())
if sys.argv[2] not in names:
    names.append(sys.argv[2])
print("\n".join(names))
PY
  [[ -f "$REPO_ROOT/skills/$s/SKILL.md" ]] && ln -s "$REPO_ROOT/skills/$s" "$proj/.claude/skills/$s"
done

echo "스킬 $SKILL · 질의 $(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1], encoding="utf-8"))))' "$TRIGGERS")개 × ${RUNS}회 · 모델 $MODEL · 함께 띄운 스킬 $(find "$proj/.claude/skills" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')개"
echo

results="$work/results.tsv"
python3 - "$TRIGGERS" "$RUNS" <<'PY' |
import json, sys
items = json.load(open(sys.argv[1], encoding="utf-8"))
for i, item in enumerate(items):
    for r in range(1, int(sys.argv[2]) + 1):
        expect = "true" if item["should_trigger"] else "false"
        sys.stdout.write("\0".join([str(i), str(r), expect, item["query"]]) + "\0")
PY
  xargs -0 -n 4 -P "$JOBS" bash "$0" --one "$proj" "$OUT" "$SKILL" "$MODEL" | sort -t $'\t' -k1,1n -k2,2n >"$results"

printf '%s\t%s\t%s\t%s\n' "판정" "켜진 스킬" "회차" "질의"
awk -F'\t' '{ printf "%-6s\t%s\t%s\t%s\n", $3, $4, $2, $5 }' "$results"
echo
awk -F'\t' '
  { n[$3]++ }
  END {
    pos = n["hit"] + n["miss"]; neg = n["ok"] + n["false"]
    printf "켜져야 할 질의: %d/%d 켜짐\n", n["hit"], pos
    printf "켜지면 안 될 질의: %d/%d 안 켜짐\n", n["ok"], neg
    printf "정확도: %d/%d\n", n["hit"] + n["ok"], pos + neg
    if (n["error"]) printf "실행 실패: %d (정확도에서 뺐다)\n", n["error"]
  }' "$results"
