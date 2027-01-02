#!/usr/bin/env bun
/**
 * 빌드 산출물을 검사한다 — 외부 출처 · 소스맵 · 번들 예산.
 *
 *   bun check-bundle.ts <dist 경로> [--allow-host example.com] [--strict] [--json]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { gzipSync } from "node:zlib";

const TEXT_SUFFIXES = new Set([".js", ".mjs", ".cjs", ".css", ".html", ".json", ".webmanifest"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

export const BUDGET_JS = 200 * 1024;
export const BUDGET_CSS = 50 * 1024;

const REQUESTING_PATTERNS: RegExp[] = [
  /(?:src|href)\s*=\s*["']\s*(https?:\/\/[A-Za-z0-9._:-]+)/g,
  /url\(\s*["']?\s*(https?:\/\/[A-Za-z0-9._:-]+)/g,
  /@import\s+["']\s*(https?:\/\/[A-Za-z0-9._:-]+)/g,
  /(?:fetch|import|importScripts)\s*\(\s*["'`]\s*(https?:\/\/[A-Za-z0-9._:-]+)/g,
  /\.(?:src|href)\s*=\s*["'`]\s*(https?:\/\/[A-Za-z0-9._:-]+)/g,
  /(?:new\s+URL|\.open)\s*\(\s*["'`]?\s*["'`](https?:\/\/[A-Za-z0-9._:-]+)/g,
];

const ANY_URL_RE = /https?:\/\/([A-Za-z0-9._:-]+)/g;
const SOURCE_MAP_RE = /sourceMappingURL=([^\s*'"]+)/g;
const IGNORED_HOST_SUFFIXES = ["www.w3.org", "www.w3.org:80", "schemas.microsoft.com", "ns.adobe.com"];

export interface Finding {
  kind: string;
  file: string;
  line: number;
  detail: string;
}

function formatFinding(f: Finding): string {
  const where = f.line > 0 ? `${f.file}:${f.line}` : f.file;
  return `  ${where}  ${f.detail}`;
}

export function isIgnoredHost(host: string, allowed: Set<string>): boolean {
  const bare = host.split(":", 1)[0];
  if (LOCAL_HOSTS.has(bare) || allowed.has(bare)) return true;
  if (IGNORED_HOST_SUFFIXES.some((suf) => bare.endsWith(suf))) return true;
  return bare.startsWith("192.168.") || bare.startsWith("10.") || bare.startsWith("172.");
}

export function scanTextAsset(path: string, allowed: Set<string>, strict = false): Finding[] {
  const found: Finding[] = [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return [{ kind: "read-error", file: path, line: 0, detail: e instanceof Error ? e.message : String(e) }];
  }
  const patterns = strict ? [ANY_URL_RE] : REQUESTING_PATTERNS;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const lineno = idx + 1;
    const seen = new Set<string>();
    for (const pattern of patterns) {
      for (const m of line.matchAll(pattern)) {
        const host = m[1].split("//").pop()!;
        if (isIgnoredHost(host, allowed) || seen.has(host)) continue;
        seen.add(host);
        found.push({ kind: "external-url", file: path, line: lineno, detail: `외부 출처 ${host}` });
      }
    }
    for (const m of line.matchAll(SOURCE_MAP_RE)) {
      found.push({ kind: "sourcemap", file: path, line: lineno, detail: `소스맵 참조 ${m[1]}` });
    }
  });
  return found;
}

export function gzipSize(path: string): number {
  try {
    return gzipSync(readFileSync(path), { level: 6 }).byteLength;
  } catch {
    return 0;
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

export function checkBudget(dist: string): [Finding[], { js: number; css: number }] {
  const totals = { js: 0, css: 0 };
  for (const path of walkFiles(dist)) {
    const ext = extname(path);
    if (ext === ".js" || ext === ".mjs") {
      totals.js += gzipSize(path);
    } else if (ext === ".css") {
      totals.css += gzipSize(path);
    }
  }
  const found: Finding[] = [];
  if (totals.js > BUDGET_JS) {
    found.push({
      kind: "budget",
      file: dist,
      line: 0,
      detail: `JS ${Math.floor(totals.js / 1024)}KB(gzip) > 예산 ${Math.floor(BUDGET_JS / 1024)}KB`,
    });
  }
  if (totals.css > BUDGET_CSS) {
    found.push({
      kind: "budget",
      file: dist,
      line: 0,
      detail: `CSS ${Math.floor(totals.css / 1024)}KB(gzip) > 예산 ${Math.floor(BUDGET_CSS / 1024)}KB`,
    });
  }
  return [found, totals];
}

export function collect(dist: string, allowed: Set<string>, strict = false): [Finding[], { js: number; css: number }] {
  const found: Finding[] = [];
  for (const path of walkFiles(dist)) {
    const ext = extname(path);
    if (ext === ".map") {
      found.push({ kind: "sourcemap", file: path, line: 0, detail: "배포물에 소스맵 파일이 있다" });
      continue;
    }
    if (TEXT_SUFFIXES.has(ext)) {
      found.push(...scanTextAsset(path, allowed, strict));
    }
  }
  const [budget, totals] = checkBudget(dist);
  return [[...found, ...budget], totals];
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let dist = "";
  const allowed: string[] = [];
  let strict = false;
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--allow-host" && i + 1 < argv.length) {
      allowed.push(argv[++i]);
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      asJson = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun check-bundle.ts <dist> [--allow-host HOST] [--strict] [--json]");
      return 0;
    } else if (!arg.startsWith("-")) {
      dist = arg;
    } else {
      console.error(`오류: 알 수 없는 옵션 — ${arg}`);
      return 2;
    }
  }

  let isDir = false;
  try {
    isDir = Boolean(dist) && statSync(dist).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    console.error(`오류: 디렉터리가 아니다 — ${dist}`);
    return 2;
  }

  const [found, totals] = collect(dist, new Set(allowed), strict);
  if (asJson) {
    console.log(JSON.stringify({ violations: found, gzipBytes: totals }, null, 1));
    return found.length > 0 ? 1 : 0;
  }

  const byKind = new Map<string, Finding[]>();
  for (const f of found) {
    const list = byKind.get(f.kind) ?? [];
    list.push(f);
    byKind.set(f.kind, list);
  }
  const labels: Array<[string, string]> = [
    ["external-url", "외부 출처"],
    ["sourcemap", "소스맵"],
    ["budget", "번들 예산"],
    ["read-error", "읽기 실패"],
  ];
  for (const [kind, label] of labels) {
    const hits = byKind.get(kind) ?? [];
    if (hits.length > 0) {
      console.log(`[Fail] ${label} ${hits.length}건`);
      for (const f of hits) console.log(formatFinding(f));
    } else {
      console.log(`[Pass] ${label} 0건`);
    }
  }
  console.log();
  console.log(`검사 경로: ${dist}`);
  console.log(`gzip 합계: JS ${Math.floor(totals.js / 1024)}KB · CSS ${Math.floor(totals.css / 1024)}KB`);
  console.log(`위반 합계: ${found.length}건`);
  return found.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
