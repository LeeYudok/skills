// check-stage-evidence.ts 가 SKILL.md 의 게이트 단언을 판정하는지 본다 (이슈 #201).
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  REQUIRED_COMMANDS,
  STAGES,
  check,
  evaluate,
  hashPath,
  verifyFiles,
} from "../scripts/check-stage-evidence.ts";

const SKILL = resolve(import.meta.dir, "..");
const SHA = "a".repeat(64);

function entry(stage: string, status = "pass", exitCode = 0, cmds?: string[]) {
  const list = cmds ?? REQUIRED_COMMANDS[stage];
  return {
    stage,
    status,
    artifact: `out/${stage}`,
    sha256: SHA,
    checks: list.map((c) => ({ command: c, exit_code: exitCode })),
  };
}

function good() {
  return { stages: STAGES.map((s) => entry(s)) };
}

function run(argv: string[], stdin?: string) {
  return evaluate(argv, stdin);
}

describe("StageEvidence", () => {
  test("test_complete_record_passes", () => {
    expect(check(good())).toEqual([]);
  });

  test("test_earlier_failure_blocks_later_pass", () => {
    const d = good();
    d.stages[1] = entry("implementation", "fail", 1);
    const errs = check(d);
    expect(errs.some((e) => e.includes("앞 단계 implementation"))).toBe(true);
  });

  test("test_failed_gate_recovered_by_retry_passes", () => {
    const d = good();
    d.stages = [
      d.stages[0],
      d.stages[1],
      entry("security", "fail", 1),
      entry("implementation"),
      entry("security"),
      entry("local-run"),
    ];
    expect(check(d)).toEqual([]);
  });

  test("test_skipped_stage_counts_as_failure", () => {
    const d = good();
    d.stages[2].status = "skipped";
    const errs = check(d);
    expect(errs.some((e) => e.includes("건너뛴"))).toBe(true);
  });

  test("test_todo_marker_is_failure", () => {
    const d = good();
    d.stages[2].checks[0].command = "run_gate.py (추가 예정)";
    expect(check(d).some((e) => e.includes("추가 예정"))).toBe(true);
  });

  test("test_missing_stage_is_failure", () => {
    const d = good();
    d.stages.splice(2, 1);
    expect(check(d).some((e) => e.includes("security 의 기록이 없다"))).toBe(true);
  });

  test("test_wrong_order_is_failure", () => {
    const d = good();
    [d.stages[1], d.stages[2]] = [d.stages[2], d.stages[1]];
    expect(check(d).some((e) => e.includes("순서"))).toBe(true);
  });

  test("test_pass_with_nonzero_exit_is_failure", () => {
    const d = good();
    d.stages[0].checks[1].exit_code = 1;
    expect(check(d).some((e) => e.includes("exit_code 가 0 이 아닌"))).toBe(true);
  });

  test("test_wrapper_bypass_is_failure", () => {
    const d = good();
    d.stages[2].checks = [{ command: "finguard scan --format rdjsonl .", exit_code: 0 }];
    expect(check(d).some((e) => e.includes("run_gate.py"))).toBe(true);
  });

  test("test_planning_needs_all_three_validators", () => {
    const d = good();
    d.stages[0].checks = d.stages[0].checks.slice(0, 1);
    const errs = check(d);
    expect(errs.some((e) => e.includes("check_badge_alignment.py"))).toBe(true);
  });

  test("test_missing_hash_or_command_is_failure", () => {
    const d = good();
    d.stages[0].sha256 = "xyz";
    d.stages[1].checks = [];
    const errs = check(d);
    expect(errs.some((e) => e.includes("sha256")) && errs.some((e) => e.includes("checks"))).toBe(
      true,
    );
  });

  test("test_security_retries_capped_at_three", () => {
    const d = good();
    const fails = Array.from({ length: 4 }, () => entry("security", "fail", 1));
    d.stages.splice(2, 0, ...fails);
    expect(check(d).some((e) => e.includes("최대 3회"))).toBe(true);
  });

  test("test_unknown_stage_name_reported", () => {
    const d = good() as { stages: unknown[] };
    d.stages.push({ stage: "deploy" });
    expect(check(d).some((e) => e.includes("알 수 없는 단계"))).toBe(true);
  });

  test("test_unreadable_input_is_tool_error", () => {
    const r = run(["-"], "{not json");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("읽지 못했다");
    expect(run([join(SKILL, "no-such.json")]).code).toBe(2);
  });

  test("test_cli_exit_codes", () => {
    expect(run(["-"], JSON.stringify(good())).code).toBe(0);
    const bad = good();
    bad.stages[3].status = "fail";
    const r = run(["-"], JSON.stringify(bad));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("위반");
  });

  test("test_verify_files_detects_changed_artifact", () => {
    const root = mkdtempSync(join(tmpdir(), "stage-ev-"));
    try {
      mkdirSync(join(root, "out"));
      const d = good();
      for (const e of d.stages) {
        const p = join(root, e.artifact);
        writeFileSync(p, "v1", "utf8");
        e.sha256 = hashPath(p);
      }
      expect(verifyFiles(d, root)).toEqual([]);
      writeFileSync(join(root, "out/security"), "v2", "utf8");
      const errs = verifyFiles(d, root);
      expect(errs.length).toBe(1);
      expect(errs[0]).toContain("sha256 과 다르다");
      unlinkSync(join(root, "out/planning"));
      expect(verifyFiles(d, root).some((e) => e.includes("가 없다"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("test_directory_hash_covers_contents_and_names", () => {
    const d = mkdtempSync(join(tmpdir(), "stage-dir-"));
    try {
      writeFileSync(join(d, "a.txt"), "x", "utf8");
      const h1 = hashPath(d);
      writeFileSync(join(d, "a.txt"), "y", "utf8");
      const h2 = hashPath(d);
      renameSync(join(d, "a.txt"), join(d, "b.txt"));
      const h3 = hashPath(d);
      expect(new Set([h1, h2, h3]).size).toBe(3);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("test_hash_subcommand_matches_sha256", () => {
    const d = mkdtempSync(join(tmpdir(), "stage-hash-"));
    try {
      const f = join(d, "sample.bin");
      writeFileSync(f, Buffer.from("abc"));
      const r = run(["hash", f]);
      expect([r.code, r.stdout.trim()]).toEqual([
        0,
        createHash("sha256").update("abc").digest("hex"),
      ]);
      expect(run(["hash", "/no/such/path"]).code).toBe(2);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
