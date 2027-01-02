// check-handoff.ts 가 SKILL.md 의 핸드오프 형식 단언을 판정하는지 본다 (이슈 #201).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate } from "../scripts/check-handoff.ts";

const FAKE_PAT = "glpat-" + "ZZZZ1111aaaa2222bbbb";

function body(over: Record<string, string> = {}): string {
  const f: Record<string, string> = {
    이슈: "https://gitlab.example.com/a/b/-/issues/7",
    작성: "2026-10-04 15:30:12.345",
    "작업 이슈/PR": "#7 (열림)",
    브랜치: "`batch/claude-20261004`  ·  워크트리: 없음 — 새로 만들 것",
    HEAD: "`abc1234` (push 됨)",
    ...over,
  };
  const head = Object.entries(f)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  return `# HANDOFF — 테스트 요약

${head}

## 지금 어디까지

로그인 화면까지 끝냈다.

## 검증 결과 (원문)

\`\`\`
Ran 3 tests ... OK
\`\`\`

## 실행 중인 것

| 대상 | 주소 | 어떻게 띄웠나 |
| --- | --- | --- |
| dev 서버 | http://127.0.0.1:5173 | pnpm dev |

## 미결 판단

없음

## 다음에 칠 명령

\`\`\`bash
cd /opt/demo/repo
pnpm test
\`\`\`

## 함정

포트가 점유돼 있으면 옮겨 간다.
`;
}

const POINTER = `# HANDOFF (포인터)

세션 인계 본문은 GitLab 이슈에 있다. 이 파일은 그 위치만 가리킨다.

- 현재 핸드오프: https://gitlab.example.com/a/b/-/issues/9
- 작성: 2026-10-04 15:30:12.345
- 요약: 리뷰 답글 대기
- 전체 목록: https://gitlab.example.com/a/b/-/issues?label_name=handoff
`;

function run(argv: string[], stdin?: string) {
  return evaluate(argv, stdin);
}

function git(d: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-C", d, "-c", "user.name=t", "-c", "user.email=t@e.com", ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

const YAML_GOOD = `schema_version: "1"
meta:
  written_at: "2026-10-04 15:30:12.345"
  location: "/opt/demo/repo"
  issue: "https://gitlab.example.com/a/b/-/issues/7"
  branch: "batch/claude-20261004"
  head: "abc1234"
  read_first: ["AGENTS.md"]
state:
  dev_server:
    port: 5173
    version: "1.10"
last_verification:
  - check: "단위 테스트"
    result: "Ran 3 tests ... OK"
    verified_after_fix: true
next_steps:
  - id: "1"
    do: "리뷰 답글 반영"
    check: "gh pr view 7"
    needs_user_confirmation: false
open_decisions: []
cautions:
  - "포트가 점유돼 있으면 옮겨 간다"
`;

function yamlDoc(sub: Record<string, string>): string {
  let text = YAML_GOOD;
  for (const [oldStr, newStr] of Object.entries(sub)) {
    expect(text).toContain(oldStr);
    text = text.replace(oldStr, newStr);
  }
  return text;
}

function withYamlSection(yamlText: string): string {
  return body() + "\n## 기계 판독용 상태\n\n```yaml\n" + yamlText + "```\n";
}

describe("CheckHandoff", () => {
  test("test_filled_body_passes", () => {
    const r = run(["-"], body());
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
  });

  test("test_english_template_labels_pass", () => {
    let en = body();
    const pairs: Array<[string, string]> = [
      ["- 이슈:", "- Issue:"],
      ["- 작성:", "- Written:"],
      ["- 작업 이슈/PR:", "- Work issue/PR:"],
      ["- 브랜치:", "- Branch:"],
      ["## 지금 어디까지", "## Where things stand"],
      ["## 검증 결과 (원문)", "## Verification results (raw)"],
      ["## 실행 중인 것", "## Currently running"],
      ["## 미결 판단", "## Open decisions"],
      ["## 다음에 칠 명령", "## Next command to run"],
      ["## 함정", "## Gotchas"],
    ];
    for (const [ko, eng] of pairs) en = en.replace(ko, eng);
    let r = run(["-"], en);
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
    r = run(["-"], en.replace("- Written: 2026-10-04 15:30:12.345", "- Written: 2026-10-04T15:30:12+09:00"));
    expect(r.code).toBe(1);
  });

  test("test_iso_timestamp_rejected", () => {
    for (const ts of ["2026-10-04T15:30:12+09:00", "2026-10-04 15:30:12"]) {
      const r = run(["-"], body({ 작성: ts }));
      expect(r.code, ts).toBe(1);
      expect(r.stdout).toContain("작성 시각");
    }
  });

  test("test_iso_in_prose_rejected_but_plain_date_ok", () => {
    const text = body().replace("로그인 화면까지", "2026-10-04T15:30:12.000+09:00 에 로그인 화면까지");
    expect(run(["-"], text).stdout).toContain("ISO 8601");
    const ok = body().replace("로그인 화면까지", "2026-10-04 에 로그인 화면까지");
    expect(run(["-"], ok).code).toBe(0);
  });

  test("test_missing_section_and_field", () => {
    const text = body().replace("## 함정", "## 기타").replace("- HEAD: `abc1234` (push 됨)\n", "");
    const r = run(["-"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("섹션 `## 함정` 이 없다");
    expect(r.stdout).toContain("필드 `HEAD`");
  });

  test("test_unfilled_template_placeholders", () => {
    const r = run(["-"], body({ 브랜치: "`<branch>`" }).replace("pnpm test", "<command>"));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("자리표시자");
  });

  test("test_relative_command_dir_rejected", () => {
    const text = body().replace("cd /opt/demo/repo", "cd repo");
    expect(run(["-"], text).stdout).toContain("절대경로 `cd`");
  });

  test("test_empty_verification_block_rejected", () => {
    const text = body().replace("Ran 3 tests ... OK", "");
    expect(run(["-"], text).stdout).toContain("검증 결과");
    expect(run(["-"], body().replace("Ran 3 tests ... OK", "안 돌림")).code).toBe(0);
  });

  test("test_secret_reported_by_position_never_value", () => {
    const text = body().replace("포트가 점유돼", `토큰은 ${FAKE_PAT} 이고 포트가 점유돼`);
    const r = run(["-"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("[glpat]");
    expect(r.stdout).toMatch(/줄 \d+: 시크릿/);
    expect(r.stdout + r.stderr).not.toContain(FAKE_PAT);
    expect(r.stdout + r.stderr).not.toContain("ZZZZ");
  });

  test("test_env_var_references_are_not_secrets", () => {
    const text = body().replace(
      "pnpm test",
      'export GITLAB_TOKEN=$(cat t)\ncurl -H "Authorization: token $FORGEJO_TOKEN" x',
    );
    expect(run(["-"], text).code).toBe(0);
  });

  test("test_pointer_form_passes", () => {
    expect(run(["-"], POINTER).code).toBe(0);
  });

  test("test_body_in_repo_handoff_md_rejected_when_tracker_exists", () => {
    const t = mkdtempSync(join(tmpdir(), "handoff-file-"));
    try {
      const p = join(t, "HANDOFF.md");
      writeFileSync(p, body(), "utf8");
      const r = run([p, "--as-file"]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("포인터만");
      writeFileSync(p, body({ 이슈: "없음 — 이 파일이 원본" }), "utf8");
      expect(run([p, "--as-file"]).code).toBe(0);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  test("test_pointer_must_not_carry_body", () => {
    const text = POINTER + "\n## 다음에 칠 명령\n\n```bash\ncd /x\n```\n";
    const r = run(["-"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("포인터에 본문 섹션");
  });

  test("test_pointer_without_url_rejected", () => {
    const r = run(["-"], POINTER.replace("https://gitlab.example.com/a/b/-/issues/9", "곧 만듦"));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("URL");
  });

  test("test_file_mode_requires_explicit_marker", () => {
    const r = run(["-"], body({ 이슈: "없음" }));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("이 파일이 원본");
  });

  test("test_unreadable_input_is_tool_error", () => {
    const r = run(["/no/such/file.md"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("읽지 못했다");
  });
});

describe("VerifyGit", () => {
  let d: string;
  let head: string;

  beforeEach(() => {
    d = mkdtempSync(join(tmpdir(), "handoff-git-"));
    git(d, "init", "-q", "-b", "main");
    git(d, "commit", "-q", "--allow-empty", "-m", "one");
    git(d, "checkout", "-q", "-b", "work");
    git(d, "commit", "-q", "--allow-empty", "-m", "two");
    head = git(d, "rev-parse", "HEAD");
  });

  afterEach(() => {
    rmSync(d, { recursive: true, force: true });
  });

  const verify = (over: Record<string, string> = {}) =>
    run(["-", "--verify-git", d], body({ 브랜치: "`work`", HEAD: `\`${head.slice(0, 10)}\``, ...over }));

  test("test_matching_branch_and_head_pass", () => {
    const r = verify();
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
  });

  test("test_branch_ahead_is_warning_only", () => {
    git(d, "commit", "-q", "--allow-empty", "-m", "three");
    const r = verify();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1커밋 앞서");
  });

  test("test_diverged_head_is_violation", () => {
    git(d, "checkout", "-q", "main");
    git(d, "checkout", "-q", "-b", "other");
    git(d, "commit", "-q", "--allow-empty", "-m", "side");
    const side = git(d, "rev-parse", "HEAD");
    const r = verify({ HEAD: `\`${side.slice(0, 10)}\`` });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("조상이 아니다");
  });

  test("test_missing_branch_and_unknown_commit", () => {
    let r = verify({ 브랜치: "`gone`" });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("어디에도 없다");
    r = verify({ HEAD: "`deadbeef`" });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("커밋이 이 레포에 없다");
  });

  test("test_verify_does_not_change_repo", () => {
    const before = git(d, "status", "--porcelain=v1", "-b") + git(d, "rev-parse", "HEAD");
    verify();
    const after = git(d, "status", "--porcelain=v1", "-b") + git(d, "rev-parse", "HEAD");
    expect(before).toBe(after);
  });

  test("test_not_a_git_repo_is_tool_error", () => {
    const t = mkdtempSync(join(tmpdir(), "handoff-nogit-"));
    try {
      const r = run(["-", "--verify-git", t], body());
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("git 대조를 하지 못했다");
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });
});

describe("HandoffYaml", () => {
  test("test_filled_yaml_passes", () => {
    const r = run(["-", "--yaml"], YAML_GOOD);
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
  });

  test("test_unquoted_date_version_and_bool_rejected", () => {
    const cases: Array<[string, string, string]> = [
      ['written_at: "2026-10-04 15:30:12.345"', "written_at: 2026-10-04 15:30:12.345", "날짜·시각"],
      ['version: "1.10"', "version: 1.10", "소수"],
      ['location: "/opt/demo/repo"', "location: yes", "불리언"],
    ];
    for (const [oldStr, newStr, why] of cases) {
      const r = run(["-", "--yaml"], yamlDoc({ [oldStr]: newStr }));
      expect(r.code, oldStr).toBe(1);
      expect(r.stdout).toContain(why);
    }
  });

  test("test_quoted_values_and_plain_ints_pass", () => {
    const text = yamlDoc({ 'version: "1.10"': 'version: "2026-10-04"', "port: 5173": "port: 8080" });
    const r = run(["-", "--yaml"], text);
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
  });

  test("test_real_float_in_state_passes", () => {
    const text = yamlDoc({ "port: 5173": "port: 5173\n    progress: 0.5\n    load: 1.25" });
    const r = run(["-", "--yaml"], text);
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
    for (const key of ["version", "release_tag", "api_revision"]) {
      const r2 = run(["-", "--yaml"], yamlDoc({ "port: 5173": `port: 5173\n    ${key}: 3.10` }));
      expect(r2.code, key).toBe(1);
      expect(r2.stdout).toContain("소수");
    }
  });

  test("test_duplicate_keys_rejected", () => {
    let r = run(["-", "--yaml"], YAML_GOOD + 'meta:\n  branch: "other"\n  head: "fff9999"\n');
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("최상위 키 `meta`");
    const dup = YAML_GOOD.replace(
      '  branch: "batch/claude-20261004"\n',
      '  branch: "batch/claude-20261004"\n  branch: "other"\n',
    );
    r = run(["-", "--yaml"], dup);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("meta.branch 가 두 번");
  });

  test("test_schema_version_and_head_must_be_quoted", () => {
    const cases: Array<[string, string, string]> = [
      ['schema_version: "1"', "schema_version: 1", "schema_version"],
      ['head: "abc1234"', "head: 1234567", "meta.head"],
    ];
    for (const [oldStr, newStr, key] of cases) {
      const r = run(["-", "--yaml"], yamlDoc({ [oldStr]: newStr }));
      expect(r.code, oldStr).toBe(1);
      expect(r.stdout).toContain(key);
    }
  });

  test("test_missing_required_key_rejected", () => {
    const text = YAML_GOOD.replace("open_decisions: []\n", "").replace("next_steps:", "steps:");
    const r = run(["-", "--yaml"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("최상위 키 `next_steps` 가 없다");
  });

  test("test_next_step_needs_check_command", () => {
    const text = yamlDoc({ '    check: "gh pr view 7"\n': "" });
    const r = run(["-", "--yaml"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("next_steps[0] 에 `check`");
  });

  test("test_next_step_check_is_counted_per_item_not_in_total", () => {
    let text =
      YAML_GOOD.split("next_steps:")[0] +
      'next_steps:\n  - id: "1"\n    do: "첫 일"\n    note: "대조 명령 없음"\n' +
      '  - id: "2"\n    check: "gh pr view 7"\n    do_not: "x"\n    do: "둘째 일"\n    check_again: "y"\n';
    let r = run(["-", "--yaml"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("next_steps[0] 에 `check`");
    expect(r.stdout).not.toContain("next_steps[1]");
    text = text.replace('    do: "둘째 일"\n', "");
    r = run(["-", "--yaml"], text);
    expect(r.stdout).toContain("next_steps[1] 에 `do`");
  });

  test("test_empty_next_steps_rejected", () => {
    const text = YAML_GOOD.split("next_steps:")[0] + "next_steps: []\nopen_decisions: []\n";
    const r = run(["-", "--yaml"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("next_steps 에 항목이 없다");
  });

  test("test_secret_in_yaml_rejected_by_position_never_value", () => {
    const text = yamlDoc({ 'result: "Ran 3 tests ... OK"': `result: "token ok ${FAKE_PAT}"` });
    const r = run(["-", "--yaml"], text);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("시크릿 모양");
    expect(r.stdout).not.toContain(FAKE_PAT);
  });

  test("test_tab_indent_rejected", () => {
    const r = run(["-", "--yaml"], YAML_GOOD.replace("  port: 5173", "\tport: 5173"));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("탭");
  });

  test("test_pair_matching_passes", () => {
    const t = mkdtempSync(join(tmpdir(), "handoff-pair-"));
    try {
      const md = join(t, "HANDOFF.md");
      writeFileSync(md, body({ 브랜치: "`batch/claude-20261004`", HEAD: "`abc1234def`" }), "utf8");
      const r = run(["-", "--yaml", "--pair", md], YAML_GOOD);
      expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  test("test_pair_mismatch_rejected", () => {
    const t = mkdtempSync(join(tmpdir(), "handoff-pair-"));
    try {
      const md = join(t, "HANDOFF.md");
      writeFileSync(
        md,
        body({ 작성: "2026-10-05 09:00:00.000", 브랜치: "`other`", HEAD: "`fff9999`" }),
        "utf8",
      );
      const r = run(["-", "--yaml", "--pair", md], YAML_GOOD);
      expect(r.code).toBe(1);
      for (const name of ["작성", "브랜치", "HEAD"]) {
        expect(r.stdout).toContain(`HANDOFF.md 의 ${name}`);
      }
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  test("test_yaml_block_in_issue_body_is_checked", () => {
    let r = run(["-"], withYamlSection(YAML_GOOD));
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
    const bad = withYamlSection(yamlDoc({ 'version: "1.10"': "version: 1.10" }));
    r = run(["-"], bad);
    expect(r.code).toBe(1);
    const line = bad.split("\n").indexOf("    version: 1.10") + 1;
    expect(r.stdout).toContain(`줄 ${line}:`);
  });

  test("test_section_without_closed_yaml_block_rejected", () => {
    for (const tail of [
      "\n## 기계 판독용 상태\n\n(작성 예정)\n",
      "\n## 기계 판독용 상태\n\n```json\n{}\n```\n",
      "\n## 기계 판독용 상태\n\n```yaml\n" + YAML_GOOD,
    ]) {
      const r = run(["-"], body() + tail);
      expect(r.code, tail.slice(0, 30)).toBe(1);
      expect(r.stdout).toContain("닫힌 ```yaml 블록이 없다");
    }
  });

  test("test_yaml_block_drift_from_body_rejected", () => {
    const text = withYamlSection(
      yamlDoc({
        'branch: "batch/claude-20261004"': 'branch: "other"',
        'head: "abc1234"': 'head: "fff9999"',
        'written_at: "2026-10-04 15:30:12.345"': 'written_at: "2026-10-05 09:00:00.000"',
      }),
    );
    const r = run(["-"], text);
    expect(r.code).toBe(1);
    for (const name of ["작성", "브랜치", "HEAD"]) {
      expect(r.stdout).toContain(`HANDOFF.md 의 ${name}`);
    }
  });

  test("test_body_without_yaml_still_passes", () => {
    const r = run(["-"], body());
    expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
  });

  test("test_yaml_verify_git_reads_branch_and_head", () => {
    const t = mkdtempSync(join(tmpdir(), "handoff-ygit-"));
    try {
      git(t, "init", "-q", "-b", "main");
      git(t, "commit", "-q", "--allow-empty", "-m", "one");
      const head = git(t, "rev-parse", "HEAD");
      const text = yamlDoc({
        'branch: "batch/claude-20261004"': 'branch: "main"',
        'head: "abc1234"': `head: "${head.slice(0, 10)}"`,
      });
      const r = run(["-", "--yaml", "--verify-git", t], text);
      expect([r.code, r.stdout.trim()]).toEqual([0, "위반 0건, 경고 0건"]);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  test("test_real_parse_flags_broken_yaml_when_pyyaml_present", () => {
    const r = run(["-", "--yaml"], YAML_GOOD + "broken: [unclosed\n");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("파싱 실패");
  });
});
