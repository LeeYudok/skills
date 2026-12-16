#!/usr/bin/env bash
# scripts/run-trigger-eval.sh 동작 테스트 (#335). 모델을 부르지 않는다.
# claude CLI 대신 스텁을 CLAUDE_BIN 으로 준다. 스텁은 STUB_MODE 에 따라 Skill 호출을 흉내 낸다.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN="$REPO_ROOT/scripts/run-trigger-eval.sh"

# triggers.json 을 가진 첫 스킬로 잰다. 스킬 이름을 하드코딩하지 않는다.
SKILL=""
for f in "$REPO_ROOT"/skills/*/tests/triggers.json; do
  SKILL="$(basename "$(dirname "$(dirname "$f")")")"
  break
done
if [[ -z "$SKILL" ]]; then
  echo "오류: tests/triggers.json 을 가진 스킬이 없다" >&2
  exit 1
fi
TRIGGERS="$REPO_ROOT/skills/$SKILL/tests/triggers.json"
POS=$(python3 -c 'import json,sys; print(sum(1 for x in json.load(open(sys.argv[1], encoding="utf-8")) if x["should_trigger"]))' "$TRIGGERS")
NEG=$(python3 -c 'import json,sys; print(sum(1 for x in json.load(open(sys.argv[1], encoding="utf-8")) if not x["should_trigger"]))' "$TRIGGERS")

STUB_DIR="$(mktemp -d)"
trap 'rm -rf "$STUB_DIR"' EXIT
cat >"$STUB_DIR/claude" <<'STUB'
#!/usr/bin/env bash
# 마지막 인자가 질의다. STUB_MODE: exact(정답대로) / always(늘 켜짐) / broken(result 없음)
q="${!#}"
ls .claude/skills >>"$STUB_SEEN"
if [[ "$STUB_MODE" == broken ]]; then
  echo '{"type":"system"}'
  exit 1
fi
want=$(python3 -c 'import json,sys
for x in json.load(open(sys.argv[1], encoding="utf-8")):
    if x["query"] == sys.argv[2]:
        print("yes" if x["should_trigger"] else "no")' "$STUB_TRIGGERS" "$q")
if [[ "$STUB_MODE" == always || "$want" == yes ]]; then
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"%s"}}]}}\n' "$STUB_SKILL"
else
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"글을 붙여 주세요"}]}}'
fi
echo '{"type":"result","result":"done"}'
STUB
chmod +x "$STUB_DIR/claude"
# 실제 홈의 전역 스킬이 판정에 끼지 않게 빈 HOME 으로 돌린다.
export HOME="$STUB_DIR/home"
mkdir -p "$HOME"
export CLAUDE_BIN="$STUB_DIR/claude" STUB_TRIGGERS="$TRIGGERS" STUB_SKILL="$SKILL" STUB_SEEN="$STUB_DIR/seen"

pass=0
fail=0
check() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    echo "  ok   $label"; pass=$((pass + 1))
  else
    echo "  FAIL $label — expected '$expected', got '$actual'"; fail=$((fail + 1))
  fi
}

echo "test: 정답대로 켜지면 모두 hit·ok 로 센다"
out="$(STUB_MODE=exact "$RUN" "$SKILL" --runs 2 --jobs 3 2>&1)"
check "exit code" "0" "$?"
check "켜져야 할 질의 집계" "켜져야 할 질의: $((POS * 2))/$((POS * 2)) 켜짐" "$(grep '^켜져야' <<<"$out")"
check "켜지면 안 될 질의 집계" "켜지면 안 될 질의: $((NEG * 2))/$((NEG * 2)) 안 켜짐" "$(grep '^켜지면' <<<"$out")"
check "줄 수 = 질의 × 회차" "$(((POS + NEG) * 2))" "$(grep -cE '^(hit|ok|miss|false|error) ' <<<"$out")"

echo "test: 늘 켜지는 스킬은 오발동으로 잡는다"
out="$(STUB_MODE=always "$RUN" "$SKILL" --runs 1 2>&1)"
check "켜지면 안 될 질의 0건 통과" "켜지면 안 될 질의: 0/$NEG 안 켜짐" "$(grep '^켜지면' <<<"$out")"
check "false 판정" "$NEG" "$(grep -c '^false ' <<<"$out")"

echo "test: 실행이 끝나지 않으면 error 로 빼고 안 켜짐으로 세지 않는다"
out="$(STUB_MODE=broken "$RUN" "$SKILL" --runs 1 2>&1)"
check "exit code" "0" "$?"
check "error 판정" "$((POS + NEG))" "$(grep -c '^error ' <<<"$out")"
check "miss 없음" "0" "$(grep -c '^miss ' <<<"$out")"
check "실행 실패 집계" "실행 실패: $((POS + NEG)) (정확도에서 뺐다)" "$(grep '^실행 실패' <<<"$out")"

echo "test: 경쟁 스킬(common 그룹)과 평가 대상을 함께 띄운다"
check "평가 대상이 보인다" "present" "$(grep -qx "$SKILL" "$STUB_SEEN" && echo present || echo absent)"
other="$(python3 -c 'import sys
cur=None
for ln in open(sys.argv[1], encoding="utf-8"):
    ln=ln.split("#",1)[0].rstrip()
    if ln and not ln.startswith(" ") and ln.endswith(":"): cur=ln[:-1]
    elif cur=="common" and ln.lstrip().startswith("- ") and ln.lstrip()[2:].strip()!=sys.argv[2]:
        print(ln.lstrip()[2:].strip()); break' "$REPO_ROOT/skills.yaml" "$SKILL")"
check "common 스킬 $other 이 보인다" "present" "$(grep -qx "$other" "$STUB_SEEN" && echo present || echo absent)"

echo "test: 잘못된 인자는 종료 코드 2"
"$RUN" >/dev/null 2>&1; check "스킬 없음" "2" "$?"
"$RUN" no-such-skill >/dev/null 2>&1; check "triggers.json 없음" "2" "$?"
"$RUN" "$SKILL" --runs 0 >/dev/null 2>&1; check "--runs 0" "2" "$?"
CLAUDE_BIN=/nonexistent/claude "$RUN" "$SKILL" >/dev/null 2>&1; check "claude 없음" "2" "$?"

echo "test: 전역 설치본이 다른 판을 가리키면 멈춘다"
mkdir -p "$HOME/.claude/skills" "$STUB_DIR/other/$SKILL"
ln -s "$STUB_DIR/other/$SKILL" "$HOME/.claude/skills/$SKILL"
out="$(STUB_MODE=exact "$RUN" "$SKILL" --runs 1 2>&1)"
check "exit code" "2" "$?"
check "가림 안내" "present" "$(grep -q '전역 설치본이 평가 대상을 가린다' <<<"$out" && echo present || echo absent)"
rm "$HOME/.claude/skills/$SKILL"
ln -s "$REPO_ROOT/skills/$SKILL" "$HOME/.claude/skills/$SKILL"
STUB_MODE=exact "$RUN" "$SKILL" --runs 1 >/dev/null 2>&1
check "같은 판을 가리키면 돈다" "0" "$?"

echo
echo "pass=$pass fail=$fail"
[[ $fail -eq 0 ]]
