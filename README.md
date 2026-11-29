# skills

Claude Code·Codex·Antigravity(agy)·Pi·Hermes·OpenCode 가 함께 쓰는 에이전트 스킬 원본이다.

```bash
git clone https://github.com/LeeYudok/skills ~/workspace/github.com/LeeYudok/skills
cd ~/workspace/github.com/LeeYudok/skills
scripts/install-skills.sh --with-agent          # 범용 스킬 + 짝 에이전트
scripts/install-skills.sh --personal --with-agent   # doksam 환경 전용 스킬까지
scripts/install-skills.sh --personal --with-agent --verify
```

설치는 심링크라 이 리포에서 `SKILL.md` 를 고치면 모든 런타임에 바로 반영된다.

| 런타임 | 읽는 경로 |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex · Pi | `~/.agents/skills/` |
| OpenCode | `~/.agents/skills/`·`~/.claude/skills/` |
| Antigravity (agy) | `~/.gemini/config/skills/` |
| Hermes | `~/.hermes/config.yaml` 의 `skills.external_dirs` (설치 스크립트가 등록) |

[dotfiles](https://github.com/LeeYudok/dotfiles) 의 `install.sh` 도 이 리포를 받아 같은 설치를 한다. [agents-scaffold](https://github.com/LeeYudok/agents-scaffold) 는 이 리포를 동기화한 사본을 두고 플러그인으로 배포한다.

## 구조

```
skills/<이름>/          스킬 36개 (평탄, 자작 스킬은 dok3-* 이름)
skills.yaml             그룹: common 20 · personal 12 · scaffold 4
templates/example-skill 새 스킬 템플릿
plugins/                플러그인 매니페스트
.claude/agents/         짝 에이전트 원본
```

스킬 목록과 설명은 [skills/README.md](skills/README.md), 작업 규칙은 [AGENTS.md](AGENTS.md).

## 이 리포에 두지 않는 것

- **외부 스킬**(superpowers·ECC·impeccable 등): 복사·포팅하지 않는다. 필요할 때 [skills/EXTERNAL-SKILLS.md](skills/EXTERNAL-SKILLS.md) 절차로 참고하거나 잠깐 설치한다.
- **전북은행 전용 `jbb-*` 스킬**: 공개 리포라 넣지 않는다. 비공개 GitLab 리포에 따로 둔다.

## 이력

이 리포는 `doksam-skills` 로 시작했고, 2026-11-15 agents-scaffold 로 합쳐졌다가(agents-scaffold #78) 2026-11-29 이름을 `skills` 로 바꾸고 다시 원본이 됐다. 2026-11-30 스킬 폴더를 `skills/<이름>/` 으로 평탄화하고(#272), 자작 스킬 이름을 `yd-*` 에서 `dok3-*` 로 바꿨다(#277·#280). `search-first` 는 지우고 ECC 원본을 참고하기로 했다(#282).

라이선스: MIT ([LICENSE](LICENSE)). 서드파티 고지는 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
