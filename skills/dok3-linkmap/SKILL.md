---
name: dok3-linkmap
description: 같은 사실을 여러 저장소·문서에 적은 곳(검사기 코드와 AGENTS.md 표, 스킬 문서 등)을 원본 블록과 사본의 연결로 묶고, 원본이 바뀌면 사본이 낡았다는 사실을 linkcheck 로 기계 판정한다. 원본 블록에 link:begin/link:end 마커를 달 때, 사본에 link:ref 를 달 때, linkcheck 가 DRIFT·MISSING 으로 실패했을 때, 연결된 파일을 고치기 전에 영향 범위를 볼 때 사용한다. "연결 지도", "linkmap", "linkcheck", "이거 고치면 어디가 같이 바뀌어야 해" 요청에 쓴다. 문서 전체 현행화는 dok3-docs-sync, 레포 에이전트 지침 세팅은 dok3-agents-yaml 이 맡는다.
---

# dok3-linkmap — 원본 블록과 사본을 잇는 연결 지도

같은 사실이 여러 곳에 적혀 있으면 한 곳만 고쳐지고 나머지는 낡는다. 이 스킬은 원본 블록과 그 사본을
명시적으로 잇는다. 원본이 바뀌면 사본마다 기계가 실패를 낸다. 사람이나 에이전트는 사본을 원본에 맞춘 뒤
해시를 갱신(stamp)해야 검사를 통과시킬 수 있다.

## 1. 구성

| 요소 | 위치 | 역할 |
| :--- | :--- | :--- |
| 저장소 목록 | skills 저장소 `links/repos.txt` | `<이름> <https URL>`. `link:ref` 의 `<repo>` 는 이 이름이다 |
| 원본 마커 | 원본 파일 | `link:begin <id>` … `link:end <id>`. 사이의 줄이 원본 블록이다 |
| 사본 마커 | 사본 파일 | `link:ref <repo>#<id> sha256=<16 hex>`. 검토했을 때의 원본 해시다 |
| 검사기 | `skills/dok3-linkmap/go` | `linkcheck check`·`impact`·`stamp`. 표준 라이브러리만 쓴다 |
| 정기 검사 | `.github/workflows/linkmap.yml` | 매일 실행한다. 실패하면 `linkmap` 라벨 이슈를 열거나 댓글을 단다 |

마커는 줄의 첫 내용이 주석 여는 기호(`//`, `#`, `<!--`, `/*`, `--`, `;`)이고 그 뒤가 `link:` 일 때만
인식한다. 문서 본문에서 마커를 설명하는 문장은 마커가 아니다. Markdown 의 펜스 코드 블록 안도 무시한다.

```go
// link:begin rust-port-imports
func coreImports() map[string]bool { ... }
// link:end rust-port-imports
```

```markdown
<!-- link:ref narak-go#rust-port-imports sha256=e6cd75d86d05576e -->
| 영역 | 위치 | 허용 |
```

- id·저장소 이름은 `[a-z0-9][a-z0-9-]*`(64바이트 이하)이고, id 는 저장소 안에서 유일하다.
- 해시는 원본 블록 본문의 SHA-256 앞 16자리다. 각 줄 끝의 공백과 `\r` 을 지운 뒤 계산한다. 마커 줄은 본문에
  넣지 않는다. 그래서 줄바꿈 방식이나 줄 끝 공백만 바뀐 것은 드리프트가 아니다.
- `testdata`·`.git`·`node_modules`·`vendor`·`.venv`·`__pycache__` 디렉터리와 바이너리, 1 MiB 를 넘는 파일은
  읽지 않는다.

## 2. 판정

| 결과 | 뜻 | 종료 코드 |
| :--- | :--- | :--- |
| `DRIFT` | 원본이 stamp 이후 바뀌었다 | 1 |
| `MISSING` | 그 저장소에 해당 id 블록이 없다 | 1 |
| `UNKNOWN-REPO` | `repos.txt` 에 없는 저장소를 가리킨다 | 1 |
| `DUPLICATE`·`NESTED`·`UNTERMINATED`·`UNMATCHED-END`·`MALFORMED` | 마커가 틀렸다 | 1 |
| `info:orphan` | 아무 사본도 가리키지 않는 원본 블록. 실패는 아니다 | 0 |
| 검사 불능 | `repos.txt` 오류, 저장소 디렉터리 없음, 읽기 오류 | 2 |

통과로 처리하는 경우는 없다. 형식이 틀렸거나 저장소를 읽지 못하면 실패다(Fail-Closed).

## 3. 절차

로컬에서는 클론이 `~/workspace/<host>/<경로>` 에 있으므로 `-root ~/workspace` 를 쓴다.

```bash
cd ~/workspace/github.com/LeeYudok/skills/skills/dok3-linkmap/go
go run . check  -repos ../../../links/repos.txt -root ~/workspace
go run . impact -repos ../../../links/repos.txt -root ~/workspace narak-go:scripts/go/rulecheck/check.go
go run . stamp  -repos ../../../links/repos.txt -root ~/workspace narak-go:AGENTS.md
```

작업 중인 브랜치가 worktree 에 있으면 임시 디렉터리에 `<host>/<경로>` 심링크를 만들어 `-root` 로 준다.
저장소 디렉터리 자체가 심링크여도 읽는다.

### 연결을 추가할 때

1. 원본 쪽 저장소가 `links/repos.txt` 에 없으면 먼저 추가한다.
2. 원본 파일에 `link:begin`/`link:end` 를 단다. Go 에서는 begin 주석 다음에 빈 줄을 둔다. 그래야 마커가
   함수의 doc comment 에 섞이지 않는다.
3. 사본에 `link:ref <repo>#<id> sha256=0000000000000000` 을 단다. `check` 의 `DRIFT` 출력에서 현재 해시를
   확인한 뒤, 사본 내용이 원본과 맞는지 본다. 맞으면 `stamp` 한다.
4. `check` 가 PASS 인지 확인한다. 원본과 사본이 다른 저장소에 있으면 저장소마다 MR/PR 을 따로 연다.

### 원본을 고치기 전·후

1. 고치기 전에 `impact <repo>:<path>` 로 그 파일의 블록에 기대는 사본을 본다.
2. 원본을 고친다. `check` 를 돌리면 사본마다 `DRIFT` 가 나온다.
3. 사본을 원본에 맞춘다. 사본이 원본을 일반화한 문서라면 바뀐 사실이 일반화에 영향을 주는지 판단한다.
4. 사본 파일마다 `stamp` 한다. stamp 는 "이 사본을 검토했다"는 확인이다. 내용은 고치지 않고 해시만 바꾼다.
   파일에 drift 말고 다른 문제가 있거나, 검사 뒤 파일이 바뀌었으면 아무것도 쓰지 않고 거부한다.

**사본을 읽지 않고 stamp 하지 않는다.** 그러면 연결 지도가 아무것도 지키지 못한다.

## 4. 검사기 자체 검증

- `go test ./...`: 문제 종류별 탐지와 위치, 정규화, 무시 규칙, Fail-Closed, stamp 거부, 결정적 출력을 본다.
- `go run ./mutation`: `link.go` 의 안전장치를 하나씩 망가뜨린 변이를 테스트가 모두 잡는지 본다. 생존이 0
  이어야 통과한다. `link.go` 를 고쳐 변이 대상 문자열이 사라지면 exit 2 로 멈춘다. 이때 변이 목록도 같이
  고친다.
- `tests/test_linkcheck.py` 가 위 두 가지를 스킬 테스트(`scripts/run-skill-tests.sh dok3-linkmap`)에 묶는다.

## Learned warnings

- (2026-12-05) 처음 만들 때 검사기 소스의 테스트 픽스처를 여러 줄 raw string 으로 쓰면, 이 저장소를 검사할 때
  그 줄이 진짜 마커로 읽힌다. 픽스처는 한 줄 문자열을 `"\n"` 으로 이어 만들거나 `testdata/` 에 둔다.
- (2026-12-05) CI 는 저장소를 `<root>/<host>/<경로>` 에 복제한다. 비공개 gitlab.com 저장소는 Actions 시크릿
  `LINKMAP_GITLAB_COM_AUTH`(`<사용자>:<읽기 전용 토큰>`)가 있어야 복제된다. 없으면 복제 단계에서 실패하고
  이슈가 열린다.
