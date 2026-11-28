# AGENTS.md — skills

**기계 판독용 정보는 [`AGENTS.yaml`](AGENTS.yaml)** 에 있다. 구성요소·경로·명령이 바뀌면 이 문서와 함께 고치고 `scripts/check-agents-yaml.sh` 로 검증한다.

## 이 리포의 역할

에이전트 스킬의 단일 원본(SSOT)이다. 스킬과 그 짝 에이전트는 여기서만 고친다.

- `LeeYudok/agents-scaffold` 는 이 리포의 같은 경로를 동기화한 읽기 전용 사본을 둔다. 그쪽 `skills/` 를 직접 고치지 않는다.
- `LeeYudok/dotfiles` 의 `install.sh` 가 이 리포를 받아 `scripts/install-skills.sh` 를 실행한다.

## 구조

경로는 agents-scaffold 와 똑같이 맞춘다. 그래야 설치 스크립트를 두 리포에서 수정 없이 쓴다.

| 경로 | 내용 |
|---|---|
| `skills/core/` | 스캐폴드 워크플로 스킬(review·status 등). 프로젝트 설치용 |
| `skills/yd-skills/skills/` | 범용 `yd-*` 와 handoff·docs-sync·memory-factcheck·skill-evolve |
| `skills/yd-skills-personal/skills/` | doksam 환경 전용 옵트인 스킬(`--personal`) |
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
| Hermes | `~/.hermes/config.yaml` 의 `skills.external_dirs` 에 `~/.agents/skills` 등록 |

링크 끝의 `SKILL.md` 는 실제 파일이어야 한다. Codex 는 심링크된 `SKILL.md` 파일을 건너뛴다.

## 작업 규칙

- 이슈 먼저 → `batch/claude-<YYYYMMDD>-<8자리 hex>` 브랜치 → PR(`Closes #N`) → merge commit(squash 금지).
- 커밋 제목은 `[<model>] <type>: <desc> (#N)`. 에이전트 커밋은 `-c user.name=claude-ai -c user.email=claude-ai@doksam.com`. hook 설치: `ln -sf ../../scripts/commit-msg.sh .git/hooks/commit-msg`.
- 스킬을 고친 뒤 `scripts/run-skill-tests.sh <스킬명>` 과 `bash tests/test_install_skills.sh` 를 돌린다. CI 는 같은 두 가지와, 실제 DB·Go·React·브라우저를 까는 `skills-*.yml`(경로 필터)을 돌린다. 머지 뒤 agents-scaffold 동기화는 그쪽 `Sync skills` 워크플로가 PR 로 연다.
