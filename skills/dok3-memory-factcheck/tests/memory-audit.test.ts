// memory-audit.ts 가 SKILL.md 의 단언대로 동작하는지 임시 디렉터리로 확인한다 (이슈 #201).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit, evaluate, structureFindings, type AuditReport } from "../scripts/memory-audit.ts";

function mem(name = "a", desc = "d", typ = "project", nested = false, body = "본문"): string {
  const t = nested ? `metadata:\n  type: ${typ}` : `type: ${typ}`;
  return `---\nname: ${name}\ndescription: ${desc}\n${t}\n---\n${body}\n`;
}

let tmp: string;
let root: string;
let repo: string;

function put(name: string, text: string): void {
  writeFileSync(join(root, name), text, "utf8");
}

function index(...names: string[]): void {
  put("MEMORY.md", "# Index\n" + names.map((n) => `- [t](${n}) — x\n`).join(""));
}

function kinds(): Set<string> {
  return new Set(structureFindings(root)[0].map((f) => `${f.kind}::${f.file}`));
}

function classify(body: string, useRepo = true) {
  put("project_a.md", mem("a", "d", "project", false, body));
  index("project_a.md");
  return audit(root, useRepo ? repo : null).memories[0];
}

function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(root).sort()) {
    out[name] = readFileSync(join(root, name)).toString("base64");
  }
  return out;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "memory-audit-"));
  root = join(tmp, "memory");
  repo = join(tmp, "repo");
  mkdirSync(root);
  mkdirSync(repo);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("Structure", () => {
  test("test_clean_dir_has_no_findings", () => {
    put("project_a.md", mem("a", "d", "project", true));
    index("project_a.md");
    expect(structureFindings(root)[0]).toEqual([]);
    expect(evaluate([root]).code).toBe(0);
  });

  test("test_index_entry_without_file", () => {
    index("project_gone.md");
    expect(kinds().has("index-dangling::project_gone.md")).toBe(true);
    expect(evaluate([root]).code).toBe(1);
  });

  test("test_file_missing_from_index", () => {
    put("project_a.md", mem("a"));
    index();
    expect(kinds().has("not-indexed::project_a.md")).toBe(true);
  });

  test("test_bad_frontmatter", () => {
    put("project_a.md", "그냥 본문\n");
    put("project_b.md", "---\nname: b\n---\n본문\n");
    put("project_c.md", mem("c", "d", "weird"));
    index("project_a.md", "project_b.md", "project_c.md");
    const k = kinds();
    expect(k.has("bad-frontmatter::project_a.md")).toBe(true);
    expect(k.has("bad-frontmatter::project_b.md")).toBe(true);
    expect(k.has("bad-frontmatter::project_c.md")).toBe(true);
  });

  test("test_broken_wikilink_and_valid_one", () => {
    put("project_a.md", mem("a", "d", "project", false, "[[project_b]] 와 [[nothing]]"));
    put("project_b.md", mem("b"));
    index("project_a.md", "project_b.md");
    const details = structureFindings(root)[0]
      .filter((f) => f.kind === "broken-link")
      .map((f) => f.detail);
    expect(details).toEqual(["[[nothing]] 대상 없음"]);
  });

  test("test_wikilink_in_code_is_not_a_link", () => {
    put("project_a.md", mem("a", "d", "project", false, "예시 `[[x]]` 와\n```\n[[y]]\n```\n"));
    index("project_a.md");
    expect(structureFindings(root)[0]).toEqual([]);
  });

  test("test_duplicate_name", () => {
    put("project_a.md", mem("same"));
    put("project_b.md", mem("same"));
    index("project_a.md", "project_b.md");
    expect(kinds().has("duplicate-name::project_a.md, project_b.md")).toBe(true);
  });

  test("test_personal_files_are_out_of_scope", () => {
    put("user_me.md", "깨진 개인 파일");
    put("project_a.md", mem("a"));
    index("project_a.md");
    expect(structureFindings(root)[0]).toEqual([]);
    expect(audit(root, null).skipped_personal).toEqual(["user_me.md"]);
  });

  test("test_missing_index_is_reported", () => {
    put("project_a.md", mem("a"));
    expect(kinds().has("no-index::MEMORY.md")).toBe(true);
  });

  test("test_missing_dir_is_usage_error", () => {
    const r = evaluate([join(root, "nope")]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("없다");
  });

  test("test_missing_repo_is_usage_error", () => {
    expect(evaluate([root, "--repo", join(repo, "nope")]).code).toBe(2);
  });
});

describe("Claims", () => {
  test("test_existing_path_is_fresh", () => {
    mkdirSync(join(repo, "scripts"));
    writeFileSync(join(repo, "scripts", "x.py"), "print(1)\n", "utf8");
    expect(classify("스크립트는 `scripts/x.py` 에 있다").class).toBe("fresh");
  });

  test("test_bare_filename_found_anywhere_is_fresh", () => {
    mkdirSync(join(repo, "deep"));
    writeFileSync(join(repo, "deep", "tool.py"), "x\n", "utf8");
    expect(classify("`tool.py` 를 쓴다").class).toBe("fresh");
  });

  test("test_moved_path_is_stale", () => {
    expect(classify("스크립트는 `scripts/old.py` 에 있다").class).toBe("stale");
  });

  test("test_symbol_present_and_absent", () => {
    writeFileSync(join(repo, "a.go"), "func Reconcile() {}\n", "utf8");
    expect(classify("`Reconcile()` 가 있다").class).toBe("fresh");
    expect(classify("`Missing()` 가 있다").class).toBe("stale");
  });

  test("test_no_repo_is_unverified_not_fresh", () => {
    expect(classify("스크립트는 `scripts/x.py` 에 있다", false).class).toBe("unverified");
  });

  test("test_issue_numbers_are_never_fresh", () => {
    const c = classify("이슈 #196 은 아직 열려 있다");
    expect(c.claims.map((x) => [x.kind, x.value, x.state])).toEqual([
      ["issue", "196", "unverified"],
    ]);
    expect(c.class).toBe("unverified");
  });

  test("test_memory_without_claims_is_not_fresh", () => {
    expect(classify("그냥 서술만 있다").class).toBe("unverified");
  });

  test("test_one_stale_claim_wins_over_fresh", () => {
    writeFileSync(join(repo, "ok.py"), "x\n", "utf8");
    expect(classify("`ok.py` 와 `gone/x.py`").class).toBe("stale");
  });

  test("test_fresh_plus_unverified_stays_unverified", () => {
    writeFileSync(join(repo, "ok.py"), "x\n", "utf8");
    expect(classify("`ok.py` 이고 #5 도 있다").class).toBe("unverified");
  });

  test("test_host_path_outside_repo_is_unverified", () => {
    const c = classify("서버 설정은 `/etc/definitely-not-here/app.conf` 에 있다");
    expect(c.claims[0].state).toBe("unverified");
  });

  test("test_glob_url_option_and_fenced_text_are_not_claims", () => {
    const body =
      '`grep --include="*.java"` 와 `*.md` 와 `https://x.example/a/b.html` 와 `--flag/x`\n' +
      "```\n`fake/path.py` #999\n```\n";
    expect(classify(body).claims).toEqual([]);
  });

  test("test_hash_inside_entity_or_word_is_not_an_issue", () => {
    expect(classify("색상 abc#12 와 &#8942;").claims).toEqual([]);
  });
});

describe("ReadOnly", () => {
  test("test_audit_never_modifies_memory", () => {
    put("project_a.md", mem("a", "d", "project", false, "`gone/x.py` #3"));
    put("project_dead.md", "깨짐");
    index("project_a.md", "ghost.md");
    const before = snapshot();
    evaluate([root, "--repo", repo]);
    evaluate([root, "--json"]);
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(root, "archive"))).toBe(false);
  });

  test("test_json_output_parses", () => {
    put("project_a.md", mem("a"));
    index("project_a.md");
    const r = evaluate([root, "--json"]);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.stdout) as AuditReport).memories[0].file).toBe("project_a.md");
  });
});
