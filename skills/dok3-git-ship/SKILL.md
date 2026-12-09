---
name: dok3-git-ship
description: 'GitLab 저장소의 이슈 등록·연결과 코드 반영 절차. 마일스톤, 엄브렐러 이슈, 여러 작업 이슈를 함께 등록하고 결과를 검증한다. "마일스톤 만들어", "엄브렐러 이슈", "작업을 이슈로 쪼개", "이슈 등록", "커밋", "푸시", "MR", "머지", "ship" 요청에 사용한다. 배치 브랜치, 모델 태그와 이슈 번호가 붙은 커밋, Closes MR, merge commit, CI 추적, 공개 GitHub 유출 검사를 다룬다.'
metadata:
  internal: true
---

# dok3-git-ship — 에이전트 작업을 GitLab 에 올리기

규칙 원본은 `~/.claude/ref-git-agents.md` (세 에이전트 공통, agents-mem 의 공통본을 각 호스트에 동기화). 이 스킬은 그 규칙을 따르는 **절차와 도구**다. 규칙과 이 문서가 다르면 원본이 우선한다. 원본 파일이 없는 환경(새 머신, 외부 설치)에서는 이 문서의 절차가 곧 규칙이다.

스크립트 위치: 이 스킬 폴더의 `scripts/` (Claude `~/.claude/skills/dok3-git-ship`, Codex `~/.agents/skills/dok3-git-ship`, Antigravity `~/.gemini/config/skills/dok3-git-ship` — 모두 doksam-skills `install.sh` 가 건 같은 원본의 심링크).

## 0. 내 값 정하기

| | Claude Code | Codex | Antigravity |
|---|---|---|---|
| `AGENT` | `claude` | `codex` | `agy` |
| 커밋 `-c` | `user.name=claude-ai user.email=claude-ai@<도메인>` | `codex-ai` / `codex-ai@<도메인>` | `agy-ai` / `agy-ai@<도메인>` |
| 모델 태그 | 지금 도는 모델 이름, 예 `[Claude Opus 5.5]` | 예 `[GPT-6 Sol]` | 예 `[Gemini 3.8 Flash]` |

모델 태그는 추측하지 말고 자기 시스템 정보에 적힌 실제 모델명을 쓴다.

```bash
SK=~/.claude/skills/dok3-git-ship/scripts      # 에이전트별 경로로
GL="$SK/glab-as.sh claude"                  # 토큰을 출력하지 않고 자기 계정으로 glab 실행
REPO=<gitlab-host>/<ns>/<repo>          # -R 에는 호스트까지 붙인다. 명령은 그 레포 폴더 안에서
$GL api user | grep '"username"'            # claude-ai 인지 확인
```

`glab-as.sh` 는 Python 3.11 미만(tomllib 없음)에서도 요청한 계정 섹션의 토큰만 읽는다. 호출한 셸의 PATH 에 따라 시스템 Python 3.9 가 잡혀도 동작한다.

## 1. 시작 전 점검

이슈 등록만 요청받으면 §2의 대상 프로젝트와 인증 계정 확인부터 시작한다.

```bash
git status -sb; git branch --show-current
$GL api "projects/<ns>%2F<repo>/merge_requests?state=opened&author_username=claude-ai"   # 내 열린 MR 있으면 그것부터 머지
$GL api "projects/<ns>%2F<repo>" | python3 -c 'import json,sys;p=json.load(sys.stdin);print(p["squash_option"],p["merge_method"])'
$SK/install-hook.sh --check || $SK/install-hook.sh   # 없으면 설치 → scripts/commit-msg.sh 를 첫 커밋에 포함
```

- `squash_option` 이 `always` 면 squash 금지 규칙과 충돌하니 사용자에게 알린다. `merge_method` 가 `ff` 면 merge commit 이 안 생기니 역시 알린다.
- 레포 AGENTS.md 에 "squash 머지" 같은 옛 문구가 있으면 원본 규칙이 우선이고, 이번 배치에서 같이 고친다.
- hook 은 본문의 `Co-Authored-By: Claude` 와 `Generated with Claude Code` 줄을 사람 커밋이어도 거부한다. `Merge` 로 시작하는 제목은 형식 검사에서 뺀다.
- jj 레포(`.jj/`)는 `jj commit` 이 git hook 을 안 돌린다. 커밋 제목을 직접 맞추고 push 전 `git log` 로 확인한다.

## 1-1. 공개 GitHub 유출 검사 (무조건)

공개(PUBLIC) GitHub 저장소로 나가는 내용에는 회사·사내 프로젝트명, 사내 저장소 경로, 내부망 IP, 개인 로컬 경로, 개인 이메일을 쓰지 않는다. 이슈·PR 본문, 코멘트, 커밋 메시지, 코드·문서 모두 해당한다. 예외는 없다.

- 금지어 패턴은 저장소 밖 `~/.config/dok3/public-leak-patterns.txt` 에 정규식으로 한 줄씩 둔다(권한 600). 이 저장소나 다른 공개 저장소에 패턴을 넣지 않는다.
- `scripts/public-leak-guard.py` 가 검사한다. 대상이 PUBLIC 일 때만 보고, 추가된 줄과 커밋 메시지만 본다. 유출을 지우는 커밋은 통과한다. 공개 여부를 알 수 없으면 공개로 본다.
- Claude Code: `~/.claude/settings.json` 의 PreToolUse(`Bash|mcp__gitlab__.*`)에 훅으로 건다. `gh pr/issue` 작성, `gh api` 쓰기, `git commit`(staged diff), `git push`(올라갈 커밋)를 deny 한다.

```json
{"matcher": "Bash|mcp__gitlab__.*",
 "hooks": [{"type": "command", "command": "python3 ~/.claude/skills/dok3-git-ship/scripts/public-leak-guard.py", "timeout": 30}]}
```

- Codex·Antigravity·사람: git pre-push hook 으로 막는다. GitHub 저장소에서 작업을 시작할 때 설치를 확인한다.

```bash
$SK/install-leak-guard.sh --check || $SK/install-leak-guard.sh      # 현재 저장소
$SK/install-leak-guard.sh --all ~/workspace/github.com              # GitHub 클론 전부
```

- 훅이 없는 경로(웹 UI, 다른 도구)로 공개 저장소에 쓸 때는 본문을 `python3 $SK/public-leak-guard.py` 와 같은 패턴으로 직접 검사한다.
- 막히면 표현을 일반화한다(예: "외부 코드 영향도 분석기", "기존 전용 검색 엔진", 환경변수). `--no-verify` 로 우회하지 않는다.
- 이미 올라갔다면 본문 수정 → 수정 이력(edited) 리비전 삭제 → 필요하면 히스토리 재작성 순서로 지운다. 히스토리 재작성·force push 는 사용자 확인 후에만 한다.

## 2. 이슈

작업 단위마다 이슈. 본문은 파일로 쓰고 "누가 판정하나"를 넣는다.

`origin`과 원격 API의 프로젝트 경로가 일치하는지 확인한다. 호스트를 지정해 인증 계정도 확인한다. 사내 GitLab의 에이전트 계정 토큰은 해당 호스트에서만 쓴다. 호스트가 다르면 그 호스트에서 허용된 계정을 사용한다. 권한 오류가 나면 계정 정책과 대상 프로젝트를 다시 확인한다.

```bash
$GL issue create -R $REPO --title "..." --description "$(cat body.md)" --yes
```

### 2.1 마일스톤·엄브렐러·작업 이슈

마일스톤과 엄브렐러를 요청받으면 GitLab에 실제로 등록하고 연결을 검증한다. 이 작업만 요청받았으면 이 절에서 마친다.

1. **찾는다.** 대상 프로젝트에서 열린·닫힌 마일스톤과 관련 이슈를 끝 페이지까지 조회한다. 같은 목표의 활성 마일스톤과 같은 작업의 열린 이슈를 재사용한다. 완료된 선행 작업은 이슈 번호를 근거로 연결한다. 재현 조건이나 판정 기준이 새로 생겼으면 그 차이를 적고 후속 이슈를 만든다. 닫힌 마일스톤을 재개하거나 기존 이슈를 다른 마일스톤으로 옮길 때는 요청 범위를 확인한다.
2. **나눈다.** 한 이슈에 독립적으로 검증할 수 있는 변경을 묶는다. 재현 조건이나 현재 코드 경로, 할 일, 판정 기준과 판정자를 적는다. 로컬에서 고쳐 검증한 상태와 원격에 머지한 상태를 구분한다. 이슈 간 선후관계가 있으면 명시한다. 마감일과 담당자는 정해졌을 때 넣는다.
3. **등록한다.** 마일스톤을 먼저 만들거나 식별한다. 엄브렐러 이슈를 그 마일스톤에 등록하고 목표·종료 기준을 적는다. 각 작업 이슈를 같은 마일스톤에 등록하고 본문에 `상위 이슈 #N`을 적는다. 엄브렐러에 `- [ ] #N 제목` 체크리스트를 넣고 GitLab 관련 이슈 링크도 만든다. 기존 엄브렐러에 항목을 추가할 때는 기존 본문과 체크 상태를 보존한다.
4. **재개한다.** 마일스톤 ID, 엄브렐러 번호, 생성한 이슈 번호를 응답에서 확인한다. 요청 중 오류나 타임아웃이 나면 같은 제목의 이슈와 링크를 먼저 다시 조회한다. 이미 생긴 항목은 이어 쓰고, 빠진 항목만 등록한다.
5. **검증한다.** 마일스톤 이슈 목록, 엄브렐러 체크리스트, 관련 이슈 링크를 다시 조회한다. 이번 등록 범위의 작업 이슈가 세 곳에 모두 있는지 번호로 대조한다. 엄브렐러 자체의 마일스톤 배정도 확인한다. 사용자에게 마일스톤·엄브렐러 링크, 작업 수와 우선순위, 미완료 항목이 있으면 그 상태를 알린다.

#### GitLab API 예시

아래 `PROJECT_ID`는 프로젝트 API가 반환한 `id`다. `MILESTONE_ID`는 마일스톤 API의 `id`다. 마일스톤 주소에 표시되는 `iid`와 구분한다. `PARENT_IID`와 `TASK_IID`는 프로젝트 안에서 보이는 이슈 번호다.

```bash
gitlab_api() { glab api --hostname "$GITLAB_HOST" "$@"; }
# 에이전트 계정이 필수인 호스트에서는 위 함수 안에서 glab-as.sh를 사용한다.
gitlab_api user
gitlab_api "projects/$PROJECT_ID"
gitlab_api --paginate "projects/$PROJECT_ID/milestones?per_page=100"
gitlab_api --paginate "projects/$PROJECT_ID/issues?scope=all&per_page=100"
# milestone.json의 키는 title, description이다.
gitlab_api --method POST --header 'Content-Type: application/json' \
  "projects/$PROJECT_ID/milestones" --input milestone.json
# parent.json과 task.json에 title, description, 숫자 milestone_id를 넣는다.
gitlab_api --method POST --header 'Content-Type: application/json' \
  "projects/$PROJECT_ID/issues" --input parent.json
gitlab_api --method POST --header 'Content-Type: application/json' \
  "projects/$PROJECT_ID/issues" --input task.json
# parent-update.json에 실제 작업 이슈 번호를 포함한 전체 description을 넣는다.
gitlab_api --method PUT --header 'Content-Type: application/json' \
  "projects/$PROJECT_ID/issues/$PARENT_IID" --input parent-update.json
gitlab_api --method POST "projects/$PROJECT_ID/issues/$PARENT_IID/links" \
  -F "target_project_id=$PROJECT_ID" -F "target_issue_iid=$TASK_IID" -f link_type=relates_to
gitlab_api --paginate "projects/$PROJECT_ID/milestones/$MILESTONE_ID/issues?per_page=100"
gitlab_api "projects/$PROJECT_ID/issues/$PARENT_IID"
gitlab_api --paginate "projects/$PROJECT_ID/issues/$PARENT_IID/links?per_page=100"
```

## 3. 배치 브랜치 · 커밋 · push

```bash
git switch main && git pull -q
git switch -c "batch/claude-$(date +%Y%m%d)-$(openssl rand -hex 4)"   # 배치마다 새 8자리 hex
BR=$(git branch --show-current)                    # 셸 상태가 안 이어지면 쓸 때마다 이렇게 다시 읽는다
git add <명시 파일만>                               # -A 금지, .env 금지
if git diff --cached | grep -iE 'glpat-|ghp_|password[[:space:]]*[:=]|secret[[:space:]]*[:=]|token[[:space:]]*[:=]'; then
  echo "시크릿 의심 — 커밋하지 않고 멈춘다(값을 확인하고 스테이징에서 뺀다)"
else
  git -c user.name=claude-ai -c user.email=claude-ai@<도메인> commit -m "[Claude Opus 5.5] docs: ... (#N)" \
    && git push -u origin HEAD                     # 수시로 push, MR 은 아직
fi
```

- 브랜치는 `batch/<agent>-<YYYYMMDD>-<8자리 hex>` 다. hex 는 배치를 시작할 때 `openssl rand -hex 4` 로 한 번 만들고 MR·정리까지 같은 이름을 쓴다.
  날짜 뒤 `-2`·`-3` 순번은 쓰지 않는다. 같은 에이전트의 세션 둘이 같은 순번을 골라 겹친다(아래 Learned warnings).
- 머지하며 지운 브랜치 이름을 다시 push 하지 않는다. 다음 배치는 새 hex 로 시작한다.
- 이슈별로 커밋을 나눈다(merge commit 으로 합쳐도 이슈 단위 `git revert` 가 되게).
- hook 이 막으면 메시지를 고친다. `--no-verify` 로 우회하지 않는다(오타 수준만 `YD_TRIVIAL=1`).

## 4. MR · 머지

```bash
$GL mr create -R $REPO --source-branch "$(git branch --show-current)" --target-branch main \
  --title "[Claude Opus 5.5] <요약>" --description "$(cat mr.md)" --remove-source-branch --yes
# mr.md 에 반드시: Closes #a #b ...   (Refs 만 쓰지 않는다)
$GL mr merge <iid> -R $REPO --remove-source-branch --yes        # --squash 붙이지 않는다
```

- push 직후 `mr merge` 가 `405 Method Not Allowed` 면 GitLab 이 아직 mergeability 를 계산 중이다(`detailed_merge_status: checking`). `mergeable` 이 될 때까지 몇 초 기다렸다가 다시 머지한다.
- 이슈를 닫으면 안 되는 부분 작업이면, 그 부분만 다루는 이슈를 새로 만들어 `Closes` 한다.
- 다른 에이전트가 먼저 머지해 충돌나면 `git merge origin/main` 으로 풀고 push (rebase·force push 금지).
- glab 은 **그 레포 폴더 안에서** 실행하고 출력을 `| tail` 로 자르지 않는다. `mr create` 는 현재 폴더의 remote 를 source 로 잡아서, 다른 폴더에서 돌리면 `422 Source project is not a fork` 가 나는데 `tail` 이 그걸 가린다. 실패하면 `--recover` 로 재시도.

## 5. 머지 후

```bash
$GL api "projects/<ns>%2F<repo>/merge_requests/<iid>" | python3 -c 'import json,sys;m=json.load(sys.stdin);print(m["state"],m["merge_commit_sha"],m["squash"])'
python3 $SK/ci_wait.py --agent claude <ns>/<repo> <merge_commit_sha>   # run_in_background 로. 배포 잡까지 끝나야 완료
$GL api "projects/<ns>%2F<repo>/issues/<N>" | grep '"state"'   # opened 면 note + close
BR=$(git branch --show-current); git switch main && git pull -q && git branch -d "$BR"
git log -1 --format='%an %s'                                   # 작성자·태그 확인
```

`ci_wait.py` 종료 코드는 0 성공(또는 파이프라인 없음), 1 실패·취소, 2 시간 초과, 3 도구 오류(glab 실패·토큰 없음)다. 3 을 CI 실패로 읽지 말고 토큰·네트워크부터 확인한다.

`m["squash"]` 가 true 면 규칙 위반이다. 사용자에게 보고한다(되돌리려면 force push 가 필요하므로 임의로 고치지 않는다).

## 메모리 미러처럼 코드 없는 운영 갱신

main 직접 커밋이 허용되는 예외지만 제목 규칙은 지킨다: `[Claude Opus 5.5] chore: sync memory mirror (#N)`.

## Learned warnings

- (2026-12-05) 공개 GitHub 저장소의 이슈·PR 본문과 커밋에 사내 프로젝트명·내부망 IP·로컬 경로가 그대로 올라갔다. 본문 수정, 히스토리 재작성, force push 까지 해야 했다. 공개 저장소로 나가는 쓰기는 public-leak-guard 를 거친다 (#312).

- (2026-10-05) 같은 에이전트(claude)의 세션 두 개가 같은 날 각자 `batch/claude-20261005-8` 을 골랐다. 한쪽이 llmgw#57 을 머지하며 브랜치를 지웠다. 직후 다른 쪽이 같은 이름으로 같은 기능을 push 했다. 작업이 중복되고 MR(!46)이 충돌로 남았다. 날짜 뒤 순번 대신 배치마다 `openssl rand -hex 4` 8자리를 붙인다 (#205).
