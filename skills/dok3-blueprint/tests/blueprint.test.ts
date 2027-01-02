// dok3-blueprint 뼈대 생성기와 검사기(check.ts)의 동작을 고정한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKILL = resolve(import.meta.dir, "..");
const NEW = join(SKILL, "scripts", "new-blueprint.sh");
const HAS_RUNTIME = Boolean(Bun.which("bun") || Bun.which("node"));

function sh(args: string[], cwd: string, env?: Record<string, string | undefined>) {
  const r = spawnSync(args[0], args.slice(1), { cwd, env: env ?? process.env, encoding: "utf8" });
  return {
    returncode: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

const META = line({ kind: "meta", title: "t", asOf: "2026-10-05" });
const LANE = line({ kind: "lane", id: "front", title: "프론트" });
const LANE2 = line({ kind: "lane", id: "back", title: "백엔드" });

function node(id = "a", lane = "front", row = 0, extra: Record<string, unknown> = {}): string {
  return line({ kind: "node", id, lane, row, title: "상자", state: "done", summary: "요약", ...extra });
}

let tmp = "";

function appDir(): string {
  return join(tmp, "frontend");
}

function scaffold(extra: string[] = [], cwd: string = tmp, env?: Record<string, string | undefined>) {
  return sh([NEW, "--no-install", ...extra], cwd, env);
}

function writeData(...lines: string[]): void {
  writeFileSync(join(appDir(), "data", "blueprint.jsonl"), lines.join("\n") + "\n", "utf8");
}

function check(...args: string[]) {
  return sh(["sh", "scripts/check.sh", ...args], appDir());
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "dok3-blueprint-"));
  sh(["git", "init", "-q"], tmp);
  writeFileSync(join(tmp, "README.md"), "x\n", "utf8");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("ScaffoldTests", () => {
  test("test_scaffold_vite_base_blueprint", () => {
    const r = scaffold();
    expect(r.returncode, r.stderr).toBe(0);
    const cfg = readFileSync(join(appDir(), "vite.config.ts"), "utf8");
    expect(cfg).toContain('base: "/blueprint/"');
    expect(cfg).not.toContain("port:");
    const pkg = JSON.parse(readFileSync(join(appDir(), "package.json"), "utf8")) as { name: string };
    expect(pkg.name.endsWith("-blueprint")).toBe(true);
    expect(JSON.stringify(pkg)).not.toContain("__NAME__");
    expect(existsSync(join(appDir(), "data", "blueprint.jsonl"))).toBe(true);
  });

  test("test_package_scripts_are_manager_neutral", () => {
    expect(scaffold().returncode).toBe(0);
    const pkg = JSON.parse(readFileSync(join(appDir(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    for (const [name, command] of Object.entries(pkg.scripts)) {
      for (const word of ["bun", "bunx", "pnpm", "npm ", "node "]) {
        expect(command.includes(word), `scripts.${name} 가 ${word} 를 직접 부른다`).toBe(false);
      }
    }
    expect(pkg.scripts.check).toBe("sh scripts/check.sh");
  });

  test("test_pm_option_is_validated_and_printed", () => {
    let r = scaffold(["--pm", "yarn"]);
    expect(r.returncode).not.toBe(0);
    expect(r.stderr).toContain("bun·pnpm·npm");
    r = scaffold(["--pm", "pnpm"]);
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("pnpm run dev");
  });

  test("test_scaffold_pins_loopback_host", () => {
    expect(scaffold().returncode).toBe(0);
    const cfg = readFileSync(join(appDir(), "vite.config.ts"), "utf8");
    expect(cfg).toContain('host: "127.0.0.1"');
  });

  test("test_scaffold_refuses_existing", () => {
    expect(scaffold().returncode).toBe(0);
    const before = readFileSync(join(appDir(), "data", "blueprint.jsonl"), "utf8");
    const r = scaffold();
    expect(r.returncode).not.toBe(0);
    expect(r.stderr).toContain("덮어쓰지 않는다");
    expect(readFileSync(join(appDir(), "data", "blueprint.jsonl"), "utf8")).toBe(before);
  });

  test("test_scaffold_dir_cannot_escape_root", () => {
    const r = scaffold(["--dir", "../outside"]);
    expect(r.returncode).not.toBe(0);
    expect(existsSync(join(tmp, "..", "outside"))).toBe(false);
  });

  test("test_not_git_repo_needs_root", () => {
    const plain = mkdtempSync(join(tmpdir(), "yd-blueprint-plain-"));
    try {
      let r = scaffold([], plain);
      expect(r.returncode).not.toBe(0);
      expect(r.stderr).toContain("--root");
      r = scaffold(["--root", plain], plain);
      expect(r.returncode, r.stderr).toBe(0);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  const bunInBare = Boolean(Bun.which("bun", { PATH: "/usr/bin:/bin" }));
  test.skipIf(bunInBare)("test_missing_bun_message", () => {
    const r = sh([NEW], tmp, { ...process.env, PATH: "/usr/bin:/bin" });
    expect(r.returncode).not.toBe(0);
    expect(r.stderr).toContain("패키지 매니저가 없다");
    expect(r.stderr).toContain("oven-sh/bun");
    expect(existsSync(appDir())).toBe(false);
  });
});

const FAKE_PM = `#!/bin/sh
echo "$PWD $*" >> "$FAKE_PM_LOG"
for a in "$@"; do
  case "$a" in add|install|-*) continue ;; esac
  name="\${a%@*}"
  mkdir -p "node_modules/$name" && echo '{}' > "node_modules/$name/package.json"
done
`;

describe("SharedDepsTests", () => {
  let binDir = "";
  let logFile = "";
  let shared = "";
  let env: Record<string, string | undefined> = {};

  beforeEach(() => {
    binDir = join(tmp, "fakebin");
    mkdirSync(binDir, { recursive: true });
    for (const pm of ["bun", "npm"]) {
      const p = join(binDir, pm);
      writeFileSync(p, FAKE_PM, "utf8");
      chmodSync(p, 0o755);
    }
    logFile = join(tmp, "pm.log");
    shared = mkdtempSync(join(tmpdir(), "yd-blueprint-deps-"));
    env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, FAKE_PM_LOG: logFile };
  });

  afterEach(() => {
    rmSync(shared, { recursive: true, force: true });
  });

  const calls = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean) : []);
  const make = (extra: string[] = [], root: string = tmp) =>
    sh([NEW, "--pm", "bun", "--deps-dir", shared, ...extra], root, env);

  test("test_deps_dir_installs_missing_once_and_links", () => {
    let r = make();
    expect(r.returncode, r.stderr).toBe(0);
    const c = calls();
    expect(c.length).toBe(2);
    expect(c[0]).toContain("add react@");
    expect(c[1]).toContain("add --dev");
    expect(c[1]).toContain("@types/react@");
    const sharedReal = realpathSync(shared);
    expect(c.every((ln) => ln.startsWith(sharedReal))).toBe(true);
    const link = join(appDir(), "node_modules");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(join(shared, "node_modules")));
    expect(existsSync(join(shared, "package.json"))).toBe(true);
    r = make(["--dir", "second"]);
    expect(r.returncode, r.stderr).toBe(0);
    expect(calls().length).toBe(2);
    expect(lstatSync(join(tmp, "second", "node_modules")).isSymbolicLink()).toBe(true);
  });

  test("test_deps_dir_parent_needs_no_link", () => {
    const proj = join(shared, "scratch");
    mkdirSync(proj, { recursive: true });
    sh(["git", "init", "-q"], proj);
    const r = make([], proj);
    expect(r.returncode, r.stderr).toBe(0);
    expect(existsSync(join(proj, "frontend", "node_modules"))).toBe(false);
    expect(existsSync(join(shared, "node_modules", "vite", "package.json"))).toBe(true);
  });

  test("test_deps_dir_npm_uses_install_save_dev", () => {
    const r = sh([NEW, "--pm", "npm", "--deps-dir", shared], tmp, env);
    expect(r.returncode, r.stderr).toBe(0);
    expect(calls()[1]).toContain("install --save-dev");
  });

  test("test_template_cache_dir_stays_in_project", () => {
    expect(scaffold().returncode).toBe(0);
    const cfg = readFileSync(join(appDir(), "vite.config.ts"), "utf8");
    expect(cfg).toContain('cacheDir: ".vite"');
    const gi = readFileSync(join(appDir(), ".gitignore"), "utf8").split(/\s+/);
    expect(gi).toContain(".vite");
  });
});

describe("CheckTests", () => {
  beforeEach(() => {
    expect(scaffold().returncode).toBe(0);
  });

  const nodeBin = Bun.which("node");
  const bunInBare = Boolean(Bun.which("bun", { PATH: "/usr/bin:/bin" }));

  test.skipIf(!HAS_RUNTIME || !nodeBin || bunInBare)("test_check_runs_on_node_without_bun", () => {
    const onlyNode = join(tmp, "only-node");
    mkdirSync(onlyNode, { recursive: true });
    symlinkSync(nodeBin!, join(onlyNode, "node"));
    const env = { ...process.env, PATH: `${onlyNode}:/usr/bin:/bin` };
    const r = sh(["sh", "scripts/check.sh", "--stale-days", "100000"], appDir(), env);
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("[OK]");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_passes_sample", () => {
    const r = check("--stale-days", "100000");
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("[OK]");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_catches_missing_path", () => {
    writeData(META, LANE, node("a", "front", 0, { paths: ["README.md", "src/nope.py"] }));
    const r = check();
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("없는 경로 'src/nope.py'");
    expect(r.stderr).not.toContain("README.md'");
  });

  test.skipIf(!HAS_RUNTIME)("test_no_paths_flag_skips_existence", () => {
    writeData(META, LANE, node("a", "front", 0, { paths: ["src/nope.py"] }));
    expect(check("--no-paths").returncode).toBe(0);
  });

  test.skipIf(!HAS_RUNTIME)("test_check_rejects_unknown_field", () => {
    writeData(META, LANE, node("a", "front", 0, { colour: "red" }));
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("알 수 없는 필드 'colour'");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_rejects_cell_collision", () => {
    writeData(META, LANE, node("a"), node("b"));
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("이미 노드가 있습니다");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_rejects_edge_to_unknown_node", () => {
    writeData(META, LANE, node("a"), line({ kind: "edge", from: "a", to: "ghost" }));
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("없는 to 'ghost'");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_rejects_bad_json_and_names_the_line", () => {
    writeData(META, "{not json}", LANE);
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("blueprint.jsonl:2");
  });

  test.skipIf(!HAS_RUNTIME)("test_check_rejects_impossible_date", () => {
    writeData(line({ kind: "meta", title: "t", asOf: "2026-13-45" }), LANE, node());
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("asOf");
  });

  test.skipIf(!HAS_RUNTIME)("test_stale_warns_but_passes", () => {
    writeData(line({ kind: "meta", title: "t", asOf: "2020-01-01" }), LANE, node());
    const r = check("--no-paths");
    expect(r.returncode).toBe(0);
    expect(r.stderr).toContain("[WARN] 기준일");
  });

  test.skipIf(!HAS_RUNTIME)("test_wide_title_warns_but_passes", () => {
    writeData(META, LANE, node("a", "front", 0, { title: "아주아주아주 긴 상자 제목이 폭을 넘는다 정말로" }));
    const r = check("--no-paths", "--stale-days", "100000");
    expect(r.returncode).toBe(0);
    expect(r.stderr).toContain("상자 폭을 넘을 수 있습니다");
  });

  test.skipIf(!HAS_RUNTIME)("test_short_latin_title_does_not_warn", () => {
    writeData(META, LANE, node("a", "front", 0, { title: "nginx 게이트 · LAN", lines: ["127.0.0.1:18555 · POST 두 개"] }));
    const r = check("--no-paths", "--stale-days", "100000");
    expect(r.returncode).toBe(0);
    expect(r.stderr).not.toContain("[WARN]");
  });

  test.skipIf(!HAS_RUNTIME)("test_links_accept_paths_and_reject_script_urls", () => {
    const ok = line({ kind: "meta", title: "t", asOf: "2026-10-05", links: [{ label: "감지 화면", href: "/detect/201/" }] });
    writeData(ok, LANE, node());
    expect(check("--no-paths", "--stale-days", "100000").returncode).toBe(0);
    const bad = line({ kind: "meta", title: "t", asOf: "2026-10-05", links: [{ label: "x", href: "javascript:alert(1)" }] });
    writeData(bad, LANE, node());
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("links");
  });

  test.skipIf(!HAS_RUNTIME)("test_group_and_boundary_edge_are_accepted", () => {
    writeData(
      META,
      LANE,
      LANE2,
      node("a"),
      node("b", "back"),
      line({ kind: "edge", from: "a", to: "b", type: "boundary" }),
      line({ kind: "group", id: "host", title: "한 호스트", nodes: ["b"] }),
    );
    const r = check("--no-paths");
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
  });

  test.skipIf(!HAS_RUNTIME)("test_group_rejects_unknown_node", () => {
    writeData(META, LANE, node("a"), line({ kind: "group", id: "host", title: "한 호스트", nodes: ["a", "ghost"] }));
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("group host: 없는 node 'ghost'");
  });

  test.skipIf(!HAS_RUNTIME)("test_long_sentence_and_field_warn_but_pass", () => {
    const longSentence = "가".repeat(61) + ".";
    writeData(
      line({ kind: "meta", title: "t", asOf: "2026-10-05", basis: "짧은 기준입니다." }),
      LANE,
      node("a", "front", 0, { summary: longSentence }),
      node("b", "front", 1, { summary: Array(13).fill("열 글자 문장입니다.").join(" ") }),
    );
    const r = check("--no-paths");
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain("node a.summary: 문장 61자");
    expect(r.stderr).toContain("node b.summary:");
    expect(r.stderr).toContain("자 안으로 줄이세요");
    expect(r.stderr).not.toContain("meta.basis");
  });

  test.skipIf(!HAS_RUNTIME)("test_sample_has_no_length_warnings", () => {
    const r = check("--no-paths");
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
    const out = r.stderr + r.stdout;
    expect(out).not.toContain("안으로 나누세요");
    expect(out).not.toContain("안으로 줄이세요");
  });

  test.skipIf(!HAS_RUNTIME)("test_tiers_layout_with_to_next_and_tags", () => {
    writeData(
      line({ kind: "meta", title: "t", asOf: "2026-10-05", layout: "tiers" }),
      line({ kind: "lane", id: "ui", title: "화면", toNext: "HTTPS / REST" }),
      LANE2,
      node("a", "ui", 0, { tags: ["React", "Vite"] }),
      node("b", "back", 0, { tags: ["Go"] }),
    );
    const r = check("--no-paths");
    expect(r.returncode, r.stdout + r.stderr).toBe(0);
  });

  test.skipIf(!HAS_RUNTIME)("test_tiers_rejects_edges", () => {
    writeData(
      line({ kind: "meta", title: "t", asOf: "2026-10-05", layout: "tiers" }),
      LANE,
      LANE2,
      node("a"),
      node("b", "back"),
      line({ kind: "edge", from: "a", to: "b" }),
    );
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("tiers 에서는 edge 를 쓸 수 없습니다");
  });

  test.skipIf(!HAS_RUNTIME)("test_to_next_rules", () => {
    writeData(META, line({ kind: "lane", id: "front", title: "프론트", toNext: "REST" }), node("a"));
    let r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("toNext 는 meta.layout 이 tiers 일 때만");
    writeData(
      line({ kind: "meta", title: "t", asOf: "2026-10-05", layout: "tiers" }),
      line({ kind: "lane", id: "front", title: "프론트", toNext: "REST" }),
      node("a"),
    );
    r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("마지막 띠에는 toNext 를 쓰지 않습니다");
  });

  test.skipIf(!HAS_RUNTIME)("test_tiers_group_must_be_one_lane_and_adjacent", () => {
    writeData(
      line({ kind: "meta", title: "t", asOf: "2026-10-05", layout: "tiers" }),
      LANE,
      LANE2,
      node("a"),
      node("b", "front", 1),
      node("c", "front", 2),
      node("d", "back", 0),
      line({ kind: "group", id: "gap", title: "떨어진 묶음", nodes: ["a", "c"] }),
      line({ kind: "group", id: "cross", title: "띠 건너기", nodes: ["a", "d"] }),
    );
    const r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("group gap: tiers 에서는 이웃한 노드만");
    expect(r.stderr).toContain("group cross: tiers 에서는 한 띠 안의 노드만");
  });

  test.skipIf(!HAS_RUNTIME)("test_tags_limits", () => {
    writeData(META, LANE, node("a", "front", 0, { tags: ["a", "b", "c", "d"] }));
    let r = check("--no-paths");
    expect(r.returncode).toBe(1);
    expect(r.stderr).toContain("tags 는 3개까지");
    writeData(
      META,
      LANE,
      node("a", "front", 0, { lines: ["한 줄", "두 줄", "세 줄"], tags: ["PostgreSQL 17 shared cluster"] }),
    );
    r = check("--no-paths");
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stderr).toContain("18자를 넘습니다");
    expect(r.stderr).toContain("lines 와 tags 를 합쳐 4줄");
  });

  test.skipIf(!HAS_RUNTIME)("test_tiers_warns_on_crowded_band", () => {
    const nodes = Array.from({ length: 7 }, (_, i) => node(`n${i}`, "front", i));
    writeData(line({ kind: "meta", title: "t", asOf: "2026-10-05", layout: "tiers" }), LANE, ...nodes);
    const r = check("--no-paths");
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stderr).toContain("노드 7개");
  });

  test.skipIf(!HAS_RUNTIME)("test_blank_lines_are_ignored", () => {
    writeData(META, "", LANE, "   ", node(), "");
    const r = check("--no-paths", "--stale-days", "100000");
    expect(r.returncode, r.stderr).toBe(0);
  });

  test.skipIf(!HAS_RUNTIME)("test_check_without_repo_needs_flag", () => {
    const plain = mkdtempSync(join(tmpdir(), "yd-blueprint-plain-"));
    try {
      expect(scaffold(["--root", plain], plain).returncode).toBe(0);
      const r = sh(["sh", "scripts/check.sh"], join(plain, "frontend"));
      expect(r.returncode).toBe(1);
      expect(r.stderr).toContain("--repo-root");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
