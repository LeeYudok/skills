# AGENTS.md — skills

**기계 판독용 정보는 [`AGENTS.yaml`](AGENTS.yaml)** 에 있다. 구성요소·경로·명령이 바뀌면 이 문서와 함께 고치고 `scripts/check-agents-yaml.sh` 로 검증한다.

## 이 리포의 역할

에이전트 스킬의 단일 원본(SSOT)이다. 스킬과 그 짝 에이전트는 여기서만 고친다.

- `LeeYudok/agents-scaffold` 는 이 리포의 같은 경로를 동기화한 읽기 전용 사본을 둔다. 그쪽 `skills/` 를 직접 고치지 않는다.
- `LeeYudok/dotfiles` 의 `install.sh` 가 이 리포를 받아 `scripts/install-skills.sh` 를 실행한다.

## 구조

스킬은 `skills/<이름>/` 한 단계에 평탄하게 둔다. 그룹은 루트 `skills.yaml` 에서만 정한다(#272).

| 경로 | 내용 |
|---|---|
| `skills/<이름>/` | 스킬 39개. 폴더 하나에 `SKILL.md`·`scripts/`·`tests/`·`references/` |
| `skills.yaml` | 그룹 정의 — `common`(기본 설치 22)·`personal`(`--personal` 13, 한 번 주면 `.skills-dist/.groups` 에 기록돼 플래그 없는 실행에도 유지 — 빼려면 `--no-personal`, #315)·`scaffold`(agents-scaffold 프로젝트 설치 전용 4) |
| `templates/example-skill/` | 새 스킬을 만들 때 복제하는 템플릿 |
| `.claude/agents/yd-*.md`, `presets/skills/personal/.claude/agents/` | 스킬 짝 에이전트 원본. Codex·agy 어댑터는 설치 때 생성 |
| `scripts/install-skills.sh` | 런타임 연결·검증 |

## 런타임 연결

| 런타임 | 읽는 경로 |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.agents/skills/` |
| Antigravity (agy) | `~/.gemini/config/skills/` |
| Pi | `~/.agents/skills/` |
| OpenCode | `~/.agents/skills/`·`~/.claude/skills/` |
| omp (oh-my-pi) | `~/.agents/skills/`·`~/.claude/skills/` |
| Hermes | `~/.hermes/config.yaml` 의 `skills.external_dirs` 에 `~/.agents/skills` 등록 |

링크 끝의 `SKILL.md` 는 실제 파일이어야 한다. Codex 는 심링크된 `SKILL.md` 파일을 건너뛴다.

한 스킬만 모든 런타임에 걸려면 `scripts/install-skills.sh --skill <이름>` 을 쓴다. 링크 대상이 그룹 설치와 같아서, 나중에 그룹 전체를 설치하면 그 스킬은 skip 된다. `--verify` 는 Codex·agy 에이전트·omp 를 각 CLI 출력으로 확인한다(omp 는 `omp render-system`). omp 에이전트는 `~/.omp/agent/agents` 를 따로 쓰므로 이 리포가 걸지 않는다.

## 작업 규칙

- 이슈 먼저 → `batch/claude-<YYYYMMDD>-<8자리 hex>` 브랜치 → PR(`Closes #N`) → merge commit(squash 금지).
- 커밋 제목은 `[<model>] <type>: <desc> (#N)`. 에이전트 커밋 작성자는 `dok3-git-ship` §0 "GitHub 커밋 작성자" 표를 따른다(Claude 는 `-c user.name=Claude -c user.email=noreply@anthropic.com`). hook 설치: `ln -sf ../../scripts/commit-msg.sh .git/hooks/commit-msg`.
- 스킬을 추가·삭제하면 `skills.yaml` 도 고친다. `tests/skills-manifest.test.ts` 가 폴더와 목록이 1:1 인지 검사한다.
- 스킬을 고친 뒤 `scripts/run-skill-tests.sh <스킬명>` 과 `bash tests/test_install_skills.sh` 를 돌린다. description 을 고쳤으면 `scripts/run-trigger-eval.sh <스킬명>` 으로 `tests/triggers.json` 발동을 다시 잰다(모델 호출, 전역 링크가 이 작업 폴더를 가리킬 때만 돈다). CI 는 같은 두 가지와, 실제 DB·Go·React·브라우저를 까는 `skills-*.yml`(경로 필터)을 돌린다. 머지 뒤 agents-scaffold 동기화는 그쪽 `Sync skills` 워크플로가 PR 로 연다.
