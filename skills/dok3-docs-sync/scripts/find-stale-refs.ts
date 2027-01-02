#!/usr/bin/env bun
/**
 * 문서가 가리키는 경로 중 실제로 없는 것을 찾는다 (Bun/TS 내장 API 전용).
 *
 * 사용:
 *   bun find-stale-refs.ts [--root DIR] [--removed-since REV]
 *                          [--include GLOB ...] [--exclude GLOB ...]
 *                          [--ignore REGEX ...] [--json] [--strict]
 *
 * 종료 코드: current 가 하나라도 있으면 1(--strict 면 history 도 셈), 없으면 0,
 * git 이나 인자 오류는 2.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEFAULT_INCLUDE = [
  "*.md", "*.mdc", "*.markdown", "*.yaml", "*.yml", "*.toml", "*.txt",
  "AGENTS*", "CLAUDE*", "GEMINI*",
];

export const DEFAULT_EXCLUDE = [
  "*lock.yaml", "*lock.yml", "*.lock", "node_modules/*", "*/node_modules/*",
  "vendor/*", "*/vendor/*", "dist/*", "*/dist/*",
];

const HISTORY_MARKERS =
  /(제거|지웠|옮겼|옮긴|폐기|철거|없앴|없애|당시|이전에는|예전|옛 |#\d+\s*(?:전|이전)\b|시점 기록|기록이다|removed|deleted|deprecated|renamed|formerly)/i;
const HISTORY_FILES = /(^|\/)(CHANGELOG|HISTORY|RELEASES?|NEWS)[^/]*$|(^|\/)archive\//i;
const PLACEHOLDER = /X\.Y|YYYY|NNNN|MM-DD|\.\.\.|…/;
const BACKTICK = /`([^`\n]+)`/g;
const MD_LINK = /\]\(([^)\s]+)\)/g;
const SKIP_TOKEN = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|~|\$)|[<>{}*?|\s]/i;

export interface Finding {
  file: string;
  line: number;
  ref: string;
  kind: "current" | "history";
  reason: string;
  text: string;
}

export interface RepoConfig {
  history: string[];
  exclude: string[];
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function posixParents(p: string): string[] {
  const out: string[] = [];
  let cur = p;
  while (true) {
    const idx = cur.lastIndexOf("/");
    if (idx <= 0) break;
    cur = cur.slice(0, idx);
    out.push(cur);
  }
  return out;
}

function posixBasename(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? p : p.slice(idx + 1);
}

function posixDirname(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? "." : p.slice(0, idx);
}

function fnmatch(target: string, pattern: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      re += ".*";
    } else if (ch === "?") {
      re += ".";
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) {
        re += "\\[";
      } else {
        let content = pattern.slice(i + 1, end);
        if (content.startsWith("!")) content = "^" + content.slice(1);
        re += `[${content}]`;
        i = end;
      }
    } else {
      re += escapeRegex(ch);
    }
  }
  re += "$";
  return new RegExp(re, "s").test(target);
}

export function expandBraces(pattern: string): string[] {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const out: string[] = [];
  for (const alt of m[1].split(",")) {
    out.push(
      ...expandBraces(pattern.slice(0, m.index) + alt + pattern.slice(m.index + m[0].length)),
    );
  }
  return out;
}

export function globMatch(path: string, patterns: string[]): boolean {
  for (const pat of patterns) {
    for (const g of expandBraces(pat)) {
      if (fnmatch(path, g.replaceAll("**", "*"))) {
        return true;
      }
    }
  }
  return false;
}

export function parseFallbackYaml(text: string): RepoConfig {
  const cfg: RepoConfig = { history: [], exclude: [] };
  const block = /^x-doc-sync:[ \t]*\n((?:[ \t]+.*\n?|[ \t]*\n)*)/m.exec(text);
  if (!block) return cfg;
  let current: keyof RepoConfig | null = null;
  for (const raw of block[1].split(/\r?\n/)) {
    const line = raw.split(" #", 1)[0].trimEnd();
    const m = /^\s+(history|exclude):\s*(\[.*\])?\s*$/.exec(line);
    if (m) {
      current = m[1] as keyof RepoConfig;
      if (m[2]) {
        const inner = m[2].slice(1, -1);
        for (const item of inner.split(",")) {
          const trimmed = item.trim().replace(/^['"]|['"]$/g, "");
          if (trimmed) cfg[current].push(trimmed);
        }
        current = null;
      }
      continue;
    }
    const itemMatch = /^\s+-\s+(.+)$/.exec(line);
    if (itemMatch && current) {
      cfg[current].push(itemMatch[1].trim().replace(/^['"]|['"]$/g, ""));
    }
  }
  return cfg;
}

export function repoConfig(root: string): RepoConfig {
  const path = join(root, "AGENTS.yaml");
  const cfg: RepoConfig = { history: [], exclude: [] };
  if (!existsSync(path) || !statSync(path).isFile()) {
    return cfg;
  }
  const text = readFileSync(path, "utf8");
  try {
    const parsed = Bun.YAML.parse(text) as Record<string, unknown> | null;
    const section = (parsed && typeof parsed === "object" ? parsed["x-doc-sync"] : null) as
      | Record<string, unknown>
      | null
      | undefined;
    if (section && typeof section === "object") {
      for (const key of ["history", "exclude"] as const) {
        const arr = section[key];
        if (Array.isArray(arr)) {
          cfg[key] = arr.map((v) => String(v));
        }
      }
    }
    return cfg;
  } catch (exc) {
    process.stderr.write(`경고: AGENTS.yaml 을 읽지 못했다(${String(exc)}) — x-doc-sync 없이 진행\n`);
    return cfg;
  }
}

class GitError extends Error {}

function git(root: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    const detail = res.stderr.toString().trim() || `exit ${res.exitCode}`;
    throw new GitError(`git ${args.join(" ")} 실패: ${detail}`);
  }
  return res.stdout.toString();
}

function trackedDocs(root: string, include: string[], exclude: string[]): string[] {
  const files = git(root, "-c", "core.quotepath=false", "ls-files")
    .split(/\r?\n/)
    .filter(Boolean);
  return files.filter((f) => {
    const name = posixBasename(f);
    if (!include.some((g) => fnmatch(name, g) || fnmatch(f, g))) return false;
    if (exclude.some((g) => fnmatch(f, g))) return false;
    return true;
  });
}

function clean(raw: string): string | null {
  let token = raw.trim().replace(/^['"]+|['"]+$/g, "");
  token = token.replace(/[),.;:]+$/, "");
  token = token.split("#", 1)[0];
  token = token.replace(/:\d+(?:-\d+)?$/, "");
  if (token.startsWith("./")) token = token.slice(2);
  if (
    !token ||
    SKIP_TOKEN.test(token) ||
    PLACEHOLDER.test(token) ||
    token.startsWith("/") ||
    token.split("/").includes("..")
  ) {
    return null;
  }
  if (!token.includes("/") && !token.includes(".")) return null;
  if (token.includes(" ") || token.length > 200) return null;
  return token;
}

function removedPaths(root: string, rev: string): { gone: Set<string>; renamed: Map<string, string> } {
  const gone = new Set<string>();
  const renamed = new Map<string, string>();
  const diff = git(root, "-c", "core.quotepath=false", "diff", "--name-status", "-M", rev, "HEAD");
  for (const line of diff.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    const status = parts[0];
    if (status.startsWith("D")) {
      gone.add(parts[1]);
    } else if (status.startsWith("R") && parts.length === 3) {
      renamed.set(parts[1], parts[2]);
    }
  }
  const before = git(root, "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", rev)
    .split(/\r?\n/)
    .filter(Boolean);
  const now = new Set(
    git(root, "-c", "core.quotepath=false", "ls-files")
      .split(/\r?\n/)
      .filter(Boolean),
  );
  const nowDirs = new Set<string>();
  for (const f of now) {
    for (const p of posixParents(f)) nowDirs.add(p);
  }
  for (const f of before) {
    for (const d of posixParents(f)) {
      if (!nowDirs.has(d)) gone.add(d);
    }
  }
  return { gone, renamed };
}

function matchRemoved(token: string, gone: Set<string>, renamed: Map<string, string>): string | null {
  const t = token.replace(/\/+$/, "");
  if (renamed.has(t)) return `renamed -> ${renamed.get(t)}`;
  if (gone.has(t)) return "removed";
  for (const g of gone) {
    if (t.startsWith(g + "/")) return "removed";
  }
  return null;
}

function knownPaths(root: string): { full: Set<string>; tails: Set<string> } {
  const full = new Set<string>();
  const files = git(root, "-c", "core.quotepath=false", "ls-files")
    .split(/\r?\n/)
    .filter(Boolean);
  for (const f of files) {
    full.add(f);
    for (const p of posixParents(f)) full.add(p);
  }
  const tails = new Set<string>();
  for (const f of full) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) {
      tails.add(parts.slice(i).join("/"));
    }
  }
  return { full, tails };
}

function bisectLeft(arr: string[], target: string): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function scan(
  root: string,
  docs: string[],
  rev: string | null,
  ignore: RegExp[],
  historyGlobs: string[] = [],
): Finding[] {
  const findings: Finding[] = [];
  const { full, tails } = knownPaths(root);
  const top = new Set<string>();
  for (const f of full) top.add(f.split("/", 1)[0]);
  const ordered = [...new Set([...full, ...tails])].sort();

  const existsSomewhere = (cand: string): boolean => {
    if (full.has(cand) || tails.has(cand)) return true;
    const i = bisectLeft(ordered, cand);
    return (
      i < ordered.length &&
      ordered[i].startsWith(cand) &&
      !ordered[i].slice(cand.length).includes("/")
    );
  };

  let gone = new Set<string>();
  let renamed = new Map<string, string>();
  let bare: RegExp | null = null;
  if (rev) {
    const removed = removedPaths(root, rev);
    gone = removed.gone;
    renamed = removed.renamed;
    const names = [...new Set([...gone, ...renamed.keys()])].sort((a, b) => b.length - a.length);
    if (names.length === 0) return findings;
    bare = new RegExp(
      `(?<![\\w/.-])(${names.map(escapeRegex).join("|")})(?=[/\\s\`'")\\],.:;]|$)`,
      "g",
    );
  }

  for (const doc of docs) {
    let lines: string[];
    try {
      const content = readFileSync(join(root, doc), "utf8");
      lines = content.split(/\r?\n/);
    } catch {
      continue;
    }
    const base = posixDirname(doc);
    const historyFile = HISTORY_FILES.test(doc) || globMatch(doc, historyGlobs);
    for (let idx = 0; idx < lines.length; idx++) {
      const no = idx + 1;
      const text = lines[idx];
      if (ignore.some((p) => p.test(text))) continue;
      const seen = new Set<string>();
      const cands: string[] = [];
      if (bare) {
        for (const m of text.matchAll(bare)) cands.push(m[1]);
      }
      for (const m of text.matchAll(BACKTICK)) cands.push(m[1]);
      for (const m of text.matchAll(MD_LINK)) cands.push(m[1]);

      for (const raw of cands) {
        const cleaned = clean(raw);
        if (!cleaned) continue;
        const token = cleaned.replace(/\/+$/, "");
        if (seen.has(token)) continue;
        seen.add(token);
        const rel = base !== "." ? `${base}/${token}` : token;
        if (existsSomewhere(token) || existsSomewhere(rel)) continue;
        let reason: string | null = null;
        if (rev) {
          reason = matchRemoved(token, gone, renamed) || matchRemoved(rel, gone, renamed);
          if (!reason) continue;
        } else {
          const first = token.split("/", 1)[0];
          if (!token.includes("/") || (!top.has(first) && !existsSync(join(root, base, first)))) {
            continue;
          }
          if (existsSync(join(root, token)) || existsSync(join(root, rel))) {
            continue;
          }
          reason = "missing";
        }
        const kind: "current" | "history" =
          historyFile || HISTORY_MARKERS.test(text) ? "history" : "current";
        findings.push({
          file: doc,
          line: no,
          ref: token,
          kind,
          reason,
          text: text.trim().slice(0, 240),
        });
      }
    }
  }
  return findings;
}

interface ParsedArgs {
  root: string;
  removedSince: string | null;
  include: string[];
  exclude: string[];
  ignore: string[];
  json: boolean;
  strict: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    root: ".",
    removedSince: null,
    include: [...DEFAULT_INCLUDE],
    exclude: [...DEFAULT_EXCLUDE],
    ignore: [],
    json: false,
    strict: false,
  };
  const takeList = (idx: number): [string[], number] => {
    const out: string[] = [];
    let j = idx + 1;
    while (j < argv.length && !argv[j].startsWith("--")) {
      out.push(argv[j]);
      j++;
    }
    return [out, j - 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" && i + 1 < argv.length) {
      args.root = argv[++i];
    } else if (a === "--removed-since" && i + 1 < argv.length) {
      args.removedSince = argv[++i];
    } else if (a === "--include") {
      const [vals, next] = takeList(i);
      args.include = vals;
      i = next;
    } else if (a === "--exclude") {
      const [vals, next] = takeList(i);
      args.exclude = vals;
      i = next;
    } else if (a === "--ignore") {
      const [vals, next] = takeList(i);
      args.ignore = vals;
      i = next;
    } else if (a === "--json") {
      args.json = true;
    } else if (a === "--strict") {
      args.strict = true;
    } else if (a === "-h" || a === "--help") {
      process.stdout.write(
        "사용: bun find-stale-refs.ts [--root DIR] [--removed-since REV] [--include GLOB ...] [--exclude GLOB ...] [--ignore REGEX ...] [--json] [--strict]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`알 수 없는 인자: ${a}`);
    }
  }
  return args;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (exc) {
    process.stderr.write(`${String(exc)}\n`);
    return 2;
  }

  let root = resolve(args.root);
  try {
    root = git(root, "rev-parse", "--show-toplevel").trim();
    if (args.removedSince) {
      git(root, "rev-parse", "--verify", `${args.removedSince}^{commit}`);
    }
  } catch (exc) {
    process.stderr.write(`${exc instanceof Error ? exc.message : String(exc)}\n`);
    return 2;
  }

  let ignore: RegExp[];
  try {
    ignore = args.ignore.map((p) => new RegExp(p));
  } catch (exc) {
    process.stderr.write(`--ignore 정규식 오류: ${exc instanceof Error ? exc.message : String(exc)}\n`);
    return 2;
  }

  const cfg = repoConfig(root);
  const docs = trackedDocs(root, args.include, args.exclude).filter(
    (d) => !globMatch(d, cfg.exclude),
  );
  const findings = scan(root, docs, args.removedSince, ignore, cfg.history);
  const current = findings.filter((f) => f.kind === "current");
  const history = findings.filter((f) => f.kind === "history");

  if (args.json) {
    process.stdout.write(
      JSON.stringify({ docs: docs.length, current, history }, null, 2) + "\n",
    );
  } else {
    const mode = args.removedSince ? `--removed-since ${args.removedSince}` : "존재 검사";
    process.stdout.write(
      `[${mode}] 문서 ${docs.length}개 — current ${current.length}건, history ${history.length}건\n`,
    );
    for (const [title, group] of [
      ["current (고칠 후보)", current],
      ["history (이력 표지 있음 — 대개 둔다)", history],
    ] as const) {
      if (group.length === 0) continue;
      process.stdout.write(`\n## ${title}\n`);
      for (const f of group) {
        process.stdout.write(`${f.file}:${f.line}  ${f.ref}  [${f.reason}]\n    ${f.text}\n`);
      }
    }
  }
  const failed = args.strict ? current.length + history.length : current.length;
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
