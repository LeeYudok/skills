// evolve-guard.ts 를 임시 git 저장소에서 검증한다 (이슈 #201).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkText } from "../scripts/evolve-guard.ts";

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "evolve-guard.ts");

const GOOD = `---
name: demo
description: 데모 스킬
---

# 본문

## Learned warnings

- (2026-08-01) 첫 경고.
- (2026-09-02) 둘째 경고.
`;

function skillMd(
  name = "demo",
  warnings: string[] = ["- (2026-08-01) 첫 경고.", "- (2026-09-02) 둘째 경고."],
  extraFm = "",
): string {
  return (
    `---\nname: ${name}\ndescription: 데모 스킬\n${extraFm}---\n\n# 본문\n\n` +
    "## Learned warnings\n\n" +
    warnings.join("\n") +
    "\n"
  );
}

describe("CheckText", () => {
  test("test_good_file_passes", () => {
    expect(checkText("demo", GOOD, GOOD, { requireSection: true })).toEqual([]);
  });

  test("test_extra_frontmatter_key_and_wrong_name", () => {
    const text = skillMd("other", undefined, "version: 2\n");
    const p = checkText("demo", text);
    expect(p.some((x) => x.includes("version"))).toBe(true);
    expect(p.some((x) => x.includes("디렉터리명"))).toBe(true);
  });

  test("test_key_already_in_base_is_kept", () => {
    const base = skillMd("demo", undefined, "user-invocable: true\n");
    expect(checkText("demo", base, base)).toEqual([]);
    const added = skillMd("demo", undefined, "user-invocable: true\nversion: 2\n");
    expect(checkText("demo", added, base).some((x) => x.includes("version"))).toBe(true);
  });

  test("test_missing_or_unclosed_frontmatter", () => {
    expect(checkText("demo", "# 제목만\n").length).toBeGreaterThan(0);
    expect(checkText("demo", "---\nname: demo\n# 닫히지 않음\n").length).toBeGreaterThan(0);
  });

  test("test_emoji_is_rejected_but_arrows_and_checks_are_not", () => {
    const bad = GOOD + "\n완료 \u{1F680}\n";
    expect(checkText("demo", bad).some((x) => x.includes("이모지"))).toBe(true);
    const ok = "---\nname: demo\ndescription: d\n---\n\n입력 → 출력, A ⇒ B, 통과 ✓, 메뉴 ⋮\n";
    expect(checkText("demo", ok)).toEqual([]);
    expect(checkText("demo", ok + "\u2705 완료\n").length).toBeGreaterThan(0);
  });

  test("test_warning_line_format", () => {
    const text = skillMd("demo", ["- 날짜 없는 경고", "- (2026-8-1) 한 자리 월", "* (2026-08-01) 별표"]);
    expect(checkText("demo", text).length).toBe(3);
  });

  test("test_impossible_date_is_rejected", () => {
    const text = skillMd("demo", ["- (2026-02-30) 없는 날짜"]);
    expect(checkText("demo", text).some((x) => x.includes("달력"))).toBe(true);
  });

  test("test_continuation_lines_are_not_warnings", () => {
    const text = skillMd("demo", ["- (2026-08-01) 첫 줄", "  이어지는 설명"]);
    expect(checkText("demo", text)).toEqual([]);
  });

  test("test_removed_warning_is_a_violation_unless_allowed", () => {
    const next = skillMd("demo", ["- (2026-09-02) 둘째 경고."]);
    expect(checkText("demo", next, GOOD).some((x) => x.includes("사라졌다"))).toBe(true);
    expect(checkText("demo", next, GOOD, { allowRemoval: true })).toEqual([]);
  });

  test("test_appending_a_warning_is_fine", () => {
    const next = GOOD + "- (2026-10-04) 셋째 경고.\n";
    expect(checkText("demo", next, GOOD)).toEqual([]);
  });

  test("test_section_stops_at_next_heading", () => {
    const text = GOOD + "\n## 다음 절\n\n- 이 줄은 경고가 아니다\n";
    expect(checkText("demo", text)).toEqual([]);
  });

  test("test_missing_section_is_ok_unless_required", () => {
    const text = "---\nname: demo\ndescription: d\n---\n\n본문\n";
    expect(checkText("demo", text)).toEqual([]);
    expect(checkText("demo", text, null, { requireSection: true }).length).toBeGreaterThan(0);
  });
});

describe("Repo", () => {
  let repo: string;

  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString();
  };

  const setTests = (code: number) => {
    const f = join(repo, "scripts", "run_tests.sh");
    writeFileSync(f, `#!/bin/sh\nexit ${code}\n`, "utf8");
    chmodSync(f, 0o755);
  };

  const cli = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", SCRIPT, ...args, "--repo", repo], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: r.exitCode,
      stdout: r.stdout.toString(),
      stderr: r.stderr.toString(),
    };
  };

  const readSkill = (name: string) => readFileSync(join(repo, "skills", name, "SKILL.md"), "utf8");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "evolve-guard-"));
    git("init", "-q");
    for (const n of ["demo", "other"]) {
      mkdirSync(join(repo, "skills", n), { recursive: true });
      writeFileSync(join(repo, "skills", n, "SKILL.md"), skillMd(n), "utf8");
    }
    mkdirSync(join(repo, "scripts"));
    setTests(0);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("test_clean_reports_dirty_tree", () => {
    expect(cli("clean").code).toBe(0);
    writeFileSync(join(repo, "stray.txt"), "x", "utf8");
    const r = cli("clean");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("stray.txt");
  });

  test("test_clean_outside_git_is_usage_error", () => {
    const d = mkdtempSync(join(tmpdir(), "evolve-nogit-"));
    try {
      const r = Bun.spawnSync(["bun", SCRIPT, "clean", "--repo", d], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(r.exitCode).toBe(2);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("test_rollback_restores_only_that_skill", () => {
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "망가진 편집", "utf8");
    const otherEdit = skillMd("other") + "\n다른 에이전트의 작업 중인 편집\n";
    writeFileSync(join(repo, "skills", "other", "SKILL.md"), otherEdit, "utf8");
    writeFileSync(join(repo, "notes.txt"), "미추적 파일", "utf8");
    expect(cli("rollback", "demo").code).toBe(0);
    expect(readSkill("demo")).toBe(skillMd("demo"));
    expect(readSkill("other")).toBe(otherEdit);
    expect(existsSync(join(repo, "notes.txt"))).toBe(true);
  });

  test("test_verify_failure_rolls_back_only_the_edited_skill", () => {
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "테스트를 깨는 편집", "utf8");
    const otherEdit = skillMd("other") + "\n병렬 편집\n";
    writeFileSync(join(repo, "skills", "other", "SKILL.md"), otherEdit, "utf8");
    setTests(3);
    const r = cli("verify", "demo");
    expect(r.code).toBe(1);
    expect(readSkill("demo")).toBe(skillMd("demo"));
    expect(readSkill("other")).toBe(otherEdit);
  });

  test("test_verify_success_keeps_the_edit", () => {
    const edited = skillMd("demo") + "\n새 내용\n";
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), edited, "utf8");
    const r = cli("verify", "demo");
    expect(r.code).toBe(0);
    expect(readSkill("demo")).toBe(edited);
  });

  test("test_verify_with_missing_test_runner_counts_as_failure", () => {
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), "편집", "utf8");
    unlinkSync(join(repo, "scripts", "run_tests.sh"));
    const r = Bun.spawnSync(["bun", SCRIPT, "verify", "demo", "--repo", repo], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode).toBe(2);
    expect(readSkill("demo")).toBe("편집");
  });

  test("test_unknown_or_traversal_skill_is_usage_error", () => {
    for (const bad of ["nope", "../etc", "Demo", ""]) {
      const r = cli("rollback", bad);
      expect(r.code, bad).toBe(2);
    }
  });

  test("test_check_uses_head_as_base_for_preservation", () => {
    writeFileSync(join(repo, "skills", "demo", "SKILL.md"), skillMd("demo", ["- (2026-09-02) 둘째 경고."]), "utf8");
    const r = cli("check", "demo");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("사라졌다");
    expect(cli("check", "demo", "--allow-removal").code).toBe(0);
  });
});
