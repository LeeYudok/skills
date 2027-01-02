// find-stale-refs.ts 회귀 테스트. 임시 git 레포에서 돌린다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { globMatch, parseFallbackYaml, type Finding } from "../scripts/find-stale-refs.ts";

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "find-stale-refs.ts");

function sh(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString();
}

function dedent(body: string): string {
  const lines = body.replace(/^\n/, "").split("\n");
  const indents = lines.filter((l) => l.trim().length > 0).map((l) => /^ */.exec(l)![0].length);
  const min = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join("\n");
}

function write(root: string, rel: string, body: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, dedent(body), "utf8");
}

function commit(root: string, msg: string): string {
  sh(root, "git", "add", "-A");
  sh(root, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg);
  return sh(root, "git", "rev-parse", "HEAD").trim();
}

interface JsonOutput {
  docs: number;
  current: Finding[];
  history: Finding[];
}

function run(root: string, ...args: string[]): { code: number; data: JsonOutput | string; stderr: string } {
  const res = Bun.spawnSync(["bun", SCRIPT, "--root", root, "--json", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = res.stdout.toString();
  const stderr = res.stderr.toString();
  return {
    code: res.exitCode,
    data: stdout.trim().startsWith("{") ? (JSON.parse(stdout) as JsonOutput) : stderr,
    stderr,
  };
}

function refs(data: JsonOutput, kind: "current" | "history"): Set<string> {
  return new Set(data[kind].map((f) => `${f.file}::${f.ref}`));
}

describe("FindStaleRefsTest", () => {
  let root: string;
  let base: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "find-stale-refs-"));
    sh(root, "git", "init", "-q");
    write(root, "backend/cmd/server/main.go", "package main\n");
    write(root, "backend/README.md", "# backend\n");
    write(root, "app/web/src/index.ts", "export {}\n");
    write(root, "pack/config/catalog.yaml", "a: 1\n");
    write(root, "docs/12_specs.md", "# specs\n");
    write(root, "old_name.md", "# old\n");
    base = commit(root, "base");

    sh(root, "git", "rm", "-q", "-r", "backend");
    sh(root, "git", "mv", "old_name.md", "new_name.md");
    write(
      root,
      "AGENTS.md",
      `
      # 지침
      서버는 \`backend/cmd/server\` 로 띄운다.
      예전 샘플 \`backend/\` 는 #9 에서 제거했다.
      웹 소스는 \`web/src\` 아래에 있다.
      카탈로그는 \`config/catalog.yaml\` 이다(팩 기준).
      명세는 \`docs/12\` 를 본다.
      안내는 [old](old_name.md) 를 본다.
      형식은 \`docs/pack-vX.Y.Z\` 처럼 쓴다.
      URL \`https://example.com/backend/x\` 는 경로가 아니다.
      `,
    );
    write(root, "CHANGELOG.md", "- `backend/cmd/server` 추가\n");
    commit(root, "remove backend");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("test_removed_since_finds_current_and_history", () => {
    const { code, data } = run(root, "--removed-since", base);
    expect(code).toBe(1);
    expect(refs(data as JsonOutput, "current").has("AGENTS.md::backend/cmd/server")).toBe(true);
  });

  test("test_history_marker_line_is_history", () => {
    const { data } = run(root, "--removed-since", base);
    expect(refs(data as JsonOutput, "history").has("AGENTS.md::backend")).toBe(true);
    expect(refs(data as JsonOutput, "current").has("AGENTS.md::backend")).toBe(false);
  });

  test("test_default_history_files", () => {
    write(root, "docs/archive/old.md", "`backend/cmd/server` 로 띄운다\n");
    commit(root, "archive");
    const { data } = run(root, "--removed-since", base);
    const history = refs(data as JsonOutput, "history");
    expect(history.has("CHANGELOG.md::backend/cmd/server")).toBe(true);
    expect(history.has("docs/archive/old.md::backend/cmd/server")).toBe(true);
  });

  test("test_current_findings_exit_1", () => {
    const res = Bun.spawnSync(["bun", SCRIPT, "--root", root, "--removed-since", base], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toBe("");
    expect(res.stdout.toString()).toContain("current");
  });

  test("test_rename_reports_new_path", () => {
    const { data } = run(root, "--removed-since", base);
    const renamed = (data as JsonOutput).current.filter((f) => f.ref === "old_name.md");
    expect(renamed.length).toBe(1);
    expect(renamed[0].reason).toBe("renamed -> new_name.md");
  });

  test("test_subproject_tail_not_reported", () => {
    const { data } = run(root, "--removed-since", base);
    const d = data as JsonOutput;
    const allRefs = new Set([...d.current, ...d.history].map((f) => f.ref));
    expect(allRefs.has("web/src")).toBe(false);
    expect(allRefs.has("config/catalog.yaml")).toBe(false);
  });

  test("test_number_abbreviation_not_reported", () => {
    write(root, "README.md", "명세는 `docs/12` 를 본다.\n");
    commit(root, "add readme");
    for (const args of [[], ["--removed-since", base]]) {
      const { data } = run(root, ...args);
      const d = data as JsonOutput;
      const allRefs = new Set([...d.current, ...d.history].map((f) => f.ref));
      expect(allRefs.has("docs/12")).toBe(false);
      expect(allRefs.has("docs/pack-vX.Y.Z")).toBe(false);
    }
  });

  test("test_existence_mode_checks_first_segment", () => {
    write(root, "README.md", "자세한 건 `docs/13_missing.md` 를 본다. 옆 레포 `other-repo/x.md`.\n");
    commit(root, "add readme");
    const { code, data } = run(root);
    expect(code).toBe(1);
    const current = new Set((data as JsonOutput).current.map((f) => f.ref));
    expect(current.has("docs/13_missing.md")).toBe(true);
    expect(current.has("other-repo/x.md")).toBe(false);
  });

  test("test_removed_top_folder_needs_removed_since", () => {
    let res = run(root);
    expect(new Set((res.data as JsonOutput).current.map((f) => f.ref)).has("backend/cmd/server")).toBe(false);
    res = run(root, "--removed-since", base);
    expect(new Set((res.data as JsonOutput).current.map((f) => f.ref)).has("backend/cmd/server")).toBe(true);
  });

  test("test_history_only_passes_unless_strict", () => {
    writeFileSync(join(root, "AGENTS.md"), "이력: 예전 `backend/` 는 #9 에서 제거했다.\n", "utf8");
    commit(root, "fix docs");
    const res1 = run(root, "--removed-since", base);
    const d1 = res1.data as JsonOutput;
    expect(d1.current).toEqual([]);
    expect(d1.history.length).toBeGreaterThan(0);
    expect(res1.code).toBe(0);
    const res2 = run(root, "--removed-since", base, "--strict");
    expect(res2.code).toBe(1);
  });

  test("test_ignore_regex", () => {
    const { data } = run(root, "--removed-since", base, "--ignore", "띄운다");
    expect(refs(data as JsonOutput, "current").has("AGENTS.md::backend/cmd/server")).toBe(false);
  });

  test("test_bad_rev_and_bad_regex_exit_2", () => {
    expect(run(root, "--removed-since", "no-such-rev").code).toBe(2);
    expect(run(root, "--removed-since", base, "--ignore", "(").code).toBe(2);
  });

  test("test_code_files_are_not_scanned", () => {
    write(root, "tools/run.py", "SERVER = 'backend/cmd/server'  # `backend/cmd/server`\n");
    write(root, "notes/untracked.md", "`backend/cmd/server`\n");
    sh(root, "git", "add", "tools/run.py");
    sh(root, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "code");
    const { data } = run(root, "--removed-since", base);
    const d = data as JsonOutput;
    const files = new Set([...d.current, ...d.history].map((f) => f.file));
    expect(files.has("tools/run.py")).toBe(false);
    expect(files.has("notes/untracked.md")).toBe(false);
    expect(files.has("AGENTS.md")).toBe(true);
  });

  test("test_exclude_option", () => {
    const { data } = run(root, "--removed-since", base, "--exclude", "AGENTS.md");
    const d = data as JsonOutput;
    expect(new Set([...d.current, ...d.history].map((f) => f.file)).has("AGENTS.md")).toBe(false);
    expect(refs(d, "history").has("CHANGELOG.md::backend/cmd/server")).toBe(true);
  });

  test("test_repo_config_history_and_exclude", () => {
    write(
      root,
      "AGENTS.yaml",
      `
      x-doc-sync:
        history:
          - AGENTS.md   # 이 레포에선 지침도 이력 취급(테스트용)
        exclude: ['notes/{a,b}/**']
      `,
    );
    write(root, "notes/a/x.md", "`backend/cmd/server`\n");
    commit(root, "config");
    const { data } = run(root, "--removed-since", base);
    const d = data as JsonOutput;
    expect(new Set(d.current.map((f) => f.file)).has("AGENTS.md")).toBe(false);
    expect(refs(d, "history").has("AGENTS.md::backend/cmd/server")).toBe(true);
    expect(new Set([...d.current, ...d.history].map((f) => f.file)).has("notes/a/x.md")).toBe(false);
  });

  test("test_repo_config_without_pyyaml", () => {
    const text =
      "name: x\nx-doc-sync:\n  history:\n    - CHANGELOG.md\n    - 'plans/**'\n  exclude: [data/**, \"b/*\"]\nother: 1\n";
    const cfg = parseFallbackYaml(text);
    expect(cfg).toEqual({
      history: ["CHANGELOG.md", "plans/**"],
      exclude: ["data/**", "b/*"],
    });
  });

  test("test_glob_brace_and_double_star", () => {
    expect(globMatch("docs/x/plans/a.md", ["docs/x/{plans,specs}/**"])).toBe(true);
    expect(globMatch("docs/x/specs/deep/b.md", ["docs/x/{plans,specs}/**"])).toBe(true);
    expect(globMatch("a/b/c.md", ["a/*"])).toBe(true);
    expect(globMatch("docs/x/other.md", ["docs/x/{plans,specs}/**"])).toBe(false);
  });

  test("test_broken_agents_yaml_falls_back", () => {
    write(root, "AGENTS.yaml", "x-doc-sync: [\n  history: {\n");
    commit(root, "broken yaml");
    const res = run(root, "--removed-since", base);
    expect(res.code, res.stderr).toBe(1);
    const d = res.data as JsonOutput;
    expect(refs(d, "current").has("AGENTS.md::backend/cmd/server")).toBe(true);
    expect(refs(d, "history").has("CHANGELOG.md::backend/cmd/server")).toBe(true);
    expect(res.stderr).toContain("경고");
  });
});
