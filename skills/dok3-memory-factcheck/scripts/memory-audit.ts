#!/usr/bin/env bun
/**
 * 메모리 디렉터리 사전 점검기 (Bun/TS 내장 API 전용, 읽기 전용).
 *
 *   bun memory-audit.ts <메모리디렉터리> [--repo <레포루트>] [--json]
 *
 * 종료 코드: 0 구조 문제 없음, 1 구조 문제 있음, 2 사용 오류(디렉터리 없음 등).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, parse } from "node:path";

const INDEX_NAME = "MEMORY.md";
const PERSONAL_PREFIX = "user_";
const TYPES = new Set(["user", "feedback", "project", "reference"]);

const INDEX_LINE = /^\s*[-*]\s*\[[^\]]*\]\(([^)\s]+)\)/;
const WIKILINK = /\[\[([^\]\n]+)\]\]/g;
const FENCE = /^```[\s\S]*?^```/gm;
const INLINE_CODE = /`([^`\n]+)`/g;
const ISSUE_REF = /(?<![\w&])#(\d{1,6})\b/g;
const SYMBOL = /^([A-Za-z_][A-Za-z0-9_.]*)\(\)$/;
const PATH_LIKE = /^[~./A-Za-z0-9_@+-][A-Za-z0-9_@+./-]*$/;
const EXT = /\.[A-Za-z0-9]{1,6}$/;

export interface StructureFinding {
  kind: string;
  file: string;
  detail: string;
}

export interface ClaimResult {
  kind: string;
  value: string;
  state: "fresh" | "stale" | "unverified";
  why: string;
}

export interface MemoryReport {
  file: string;
  class: "fresh" | "stale" | "unverified";
  claims: ClaimResult[];
}

export interface AuditReport {
  structure: StructureFinding[];
  memories: MemoryReport[];
  skipped_personal: string[];
}

export function parseFrontmatter(
  text: string,
): [Record<string, unknown>, string | null] {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return [{}, "frontmatter 없음"];
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) {
    return [{}, "frontmatter 가 닫히지 않음"];
  }
  const fields: Record<string, unknown> = {};
  let parent: string | null = null;
  for (let i = 1; i < end; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const m = /^(\s*)([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(raw);
    if (!m) {
      return [fields, `해석할 수 없는 줄: ${raw.trim().slice(0, 40)}`];
    }
    const [, indent, key, rawVal] = m;
    const val = rawVal.trim().replace(/^["']|["']$/g, "");
    if (indent && parent !== null) {
      const container = fields[parent];
      if (container && typeof container === "object" && !Array.isArray(container)) {
        (container as Record<string, string>)[key] = val;
      }
    } else if (val === "") {
      fields[key] = {};
      parent = key;
    } else {
      fields[key] = val;
      parent = null;
    }
  }
  return [fields, null];
}

function memoryType(fields: Record<string, unknown>): string {
  let t = fields["type"];
  if (!t && fields["metadata"] && typeof fields["metadata"] === "object") {
    t = (fields["metadata"] as Record<string, unknown>)["type"];
  }
  return typeof t === "string" ? t : "";
}

function bodyOf(text: string): string {
  if (!text.startsWith("---")) return text;
  const first = text.indexOf("\n---");
  if (first === -1) return text;
  const second = text.indexOf("\n---", first + 4);
  if (second === -1) return text.slice(first + 4);
  return text.slice(second + 4);
}

function readTextSafe(path: string): string {
  return readFileSync(path).toString("utf8");
}

function expandUser(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function findFileByName(dir: string, targetName: string): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of entries) {
    if (ent.name === ".git") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (findFileByName(full, targetName)) return true;
    } else if (ent.name === targetName) {
      return true;
    }
  }
  return false;
}

export function structureFindings(root: string): [StructureFinding[], string[]] {
  const findings: StructureFinding[] = [];
  const files = readdirSync(root)
    .filter((name) => name.endsWith(".md") && name !== INDEX_NAME)
    .sort()
    .map((name) => join(root, name));
  const scoped = files.filter((p) => !basename(p).startsWith(PERSONAL_PREFIX));
  const names = new Map<string, string[]>();

  for (const p of scoped) {
    const fileName = basename(p);
    const [fields, err] = parseFrontmatter(readTextSafe(p));
    if (err) {
      findings.push({ kind: "bad-frontmatter", file: fileName, detail: err });
      continue;
    }
    for (const key of ["name", "description"] as const) {
      const v = fields[key];
      if (typeof v !== "string" || !v) {
        findings.push({ kind: "bad-frontmatter", file: fileName, detail: `${key} 없음` });
      }
    }
    const t = memoryType(fields);
    if (!t) {
      findings.push({ kind: "bad-frontmatter", file: fileName, detail: "type 없음" });
    } else if (!TYPES.has(t)) {
      findings.push({ kind: "bad-frontmatter", file: fileName, detail: `알 수 없는 type: ${t}` });
    }
    if (typeof fields["name"] === "string" && fields["name"]) {
      const list = names.get(fields["name"]) ?? [];
      list.push(fileName);
      names.set(fields["name"], list);
    }
  }

  for (const [name, owners] of names.entries()) {
    if (owners.length > 1) {
      findings.push({
        kind: "duplicate-name",
        file: owners.join(", "),
        detail: `name '${name}' 중복`,
      });
    }
  }

  const indexPath = join(root, INDEX_NAME);
  const indexed = new Set<string>();
  if (existsSync(indexPath) && statSync(indexPath).isFile()) {
    for (const line of readTextSafe(indexPath).split(/\r?\n/)) {
      const m = INDEX_LINE.exec(line);
      if (!m) continue;
      const target = m[1];
      if (target.includes("://")) continue;
      indexed.add(target);
      const targetPath = join(root, target);
      if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
        findings.push({
          kind: "index-dangling",
          file: target,
          detail: "인덱스가 가리키는 파일이 없음",
        });
      }
    }
    for (const p of scoped) {
      const fileName = basename(p);
      if (!indexed.has(fileName)) {
        findings.push({ kind: "not-indexed", file: fileName, detail: "인덱스에 없음" });
      }
    }
  } else {
    findings.push({ kind: "no-index", file: INDEX_NAME, detail: "인덱스 파일 없음" });
  }

  const stems = new Set(files.map((p) => parse(p).name));
  for (const p of scoped) {
    const fileName = basename(p);
    let text = bodyOf(readTextSafe(p));
    text = text.replace(FENCE, "").replace(INLINE_CODE, "");
    for (const m of text.matchAll(WIKILINK)) {
      const link = m[1];
      if (!stems.has(link.split("|", 1)[0].trim())) {
        findings.push({
          kind: "broken-link",
          file: fileName,
          detail: `[[${link}]] 대상 없음`,
        });
      }
    }
  }
  return [findings, files];
}

export function extractClaims(text: string): Array<[string, string]> {
  const body = bodyOf(text).replace(FENCE, "");
  const claims: Array<[string, string]> = [];
  const seen = new Set<string>();
  const add = (kind: string, value: string) => {
    const k = `${kind}\0${value}`;
    if (!seen.has(k)) {
      seen.add(k);
      claims.push([kind, value]);
    }
  };
  for (const m of body.matchAll(INLINE_CODE)) {
    const tok = m[1].trim();
    const sym = SYMBOL.exec(tok);
    if (sym) {
      add("symbol", sym[1]);
    } else if (
      (tok.includes("/") || EXT.test(tok)) &&
      PATH_LIKE.test(tok) &&
      !tok.includes("://") &&
      ![...tok].some((c) => "*?{}".includes(c)) &&
      !tok.startsWith("-")
    ) {
      add("path", tok);
    }
  }
  const stripped = body.replace(INLINE_CODE, "");
  for (const m of stripped.matchAll(ISSUE_REF)) {
    add("issue", m[1]);
  }
  return claims;
}

function checkClaim(
  kind: string,
  value: string,
  repo: string | null,
): ["fresh" | "stale" | "unverified", string] {
  if (kind === "issue") {
    return ["unverified", "이슈 트래커를 조회하지 않음"];
  }
  if (repo === null) {
    return ["unverified", "--repo 없음, 원본에 접근 못 함"];
  }
  if (kind === "path") {
    const outside = value.startsWith("~") || value.startsWith("/");
    const p = outside ? expandUser(value) : join(repo, value);
    if (existsSync(p)) {
      return ["fresh", "경로 있음"];
    }
    if (!value.includes("/") && !outside && findFileByName(repo, value)) {
      return ["fresh", "파일 이름이 레포 어딘가에 있음"];
    }
    if (outside) {
      return ["unverified", "레포 밖 경로는 이 머신에 없을 수 있음"];
    }
    return ["stale", "경로 없음"];
  }
  if (kind === "symbol") {
    try {
      const r = Bun.spawnSync(
        ["grep", "-rlF", "--exclude-dir=.git", "--", `${value}(`, repo],
        { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
      );
      if (r.exitCode === 0 && r.stdout.toString().trim().length > 0) {
        return ["fresh", "심볼 있음"];
      }
      if (r.exitCode === 1) {
        return ["stale", "심볼 grep 결과 없음"];
      }
      return ["unverified", "grep 실패"];
    } catch {
      return ["unverified", "grep 을 실행하지 못함"];
    }
  }
  return ["unverified", "알 수 없는 단언 종류"];
}

function classifyFile(checked: ClaimResult[]): "fresh" | "stale" | "unverified" {
  const states = checked.map((c) => c.state);
  if (states.includes("stale")) return "stale";
  if (states.length > 0 && states.every((s) => s === "fresh")) return "fresh";
  return "unverified";
}

export function audit(root: string, repo: string | null): AuditReport {
  const [findings, files] = structureFindings(root);
  const memories: MemoryReport[] = [];
  const skipped: string[] = [];
  for (const p of files) {
    const fileName = basename(p);
    if (fileName.startsWith(PERSONAL_PREFIX)) {
      skipped.push(fileName);
      continue;
    }
    const text = readTextSafe(p);
    const checked: ClaimResult[] = extractClaims(text).map(([kind, value]) => {
      const [state, why] = checkClaim(kind, value, repo);
      return { kind, value, state, why };
    });
    memories.push({ file: fileName, class: classifyFile(checked), claims: checked });
  }
  return { structure: findings, memories, skipped_personal: skipped };
}

function render(report: AuditReport): string {
  const out: string[] = [];
  out.push(`구조 문제 ${report.structure.length}건`);
  for (const f of report.structure) {
    out.push(`  [${f.kind}] ${f.file}: ${f.detail}`);
  }
  const counts: Record<string, number> = {};
  for (const m of report.memories) {
    counts[m.class] = (counts[m.class] ?? 0) + 1;
  }
  out.push(
    "분류 " + (["fresh", "stale", "unverified"] as const).map((k) => `${k} ${counts[k] ?? 0}`).join(", "),
  );
  for (const m of report.memories) {
    if (m.class !== "fresh") {
      const bad = m.claims.filter((c) => c.state !== "fresh").slice(0, 4);
      out.push(
        `  ${m.class.padEnd(10)} ${m.file}  ` +
          bad.map((c) => `${c.kind} ${c.value} (${c.why})`).join("; "),
      );
    }
  }
  if (report.skipped_personal.length > 0) {
    out.push("개인 파일 제외: " + report.skipped_personal.join(", "));
  }
  return out.join("\n");
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function evaluate(argv: string[]): RunResult {
  let memoryDir: string | null = null;
  let repoArg: string | null = null;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && i + 1 < argv.length) {
      repoArg = argv[++i];
    } else if (a === "--json") {
      asJson = true;
    } else if (a === "-h" || a === "--help") {
      return {
        code: 0,
        stdout: "사용: bun memory-audit.ts <메모리디렉터리> [--repo <레포루트>] [--json]\n",
        stderr: "",
      };
    } else if (a.startsWith("-")) {
      return { code: 2, stdout: "", stderr: `알 수 없는 인자: ${a}\n` };
    } else if (memoryDir === null) {
      memoryDir = a;
    } else {
      return { code: 2, stdout: "", stderr: `인자가 너무 많다: ${a}\n` };
    }
  }
  if (memoryDir === null) {
    return { code: 2, stdout: "", stderr: "메모리 디렉터리 인자가 없다\n" };
  }
  if (!existsSync(memoryDir) || !statSync(memoryDir).isDirectory()) {
    return { code: 2, stdout: "", stderr: `메모리 디렉터리가 없다: ${memoryDir}\n` };
  }
  if (repoArg !== null && (!existsSync(repoArg) || !statSync(repoArg).isDirectory())) {
    return { code: 2, stdout: "", stderr: `레포 경로가 없다: ${repoArg}\n` };
  }
  const report = audit(memoryDir, repoArg);
  const stdout = (asJson ? JSON.stringify(report, null, 2) : render(report)) + "\n";
  return { code: report.structure.length > 0 ? 1 : 0, stdout, stderr: "" };
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const res = evaluate(argv);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.code;
}

if (import.meta.main) {
  process.exit(main());
}
