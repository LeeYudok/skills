#!/usr/bin/env bun
/**
 * 파이프라인 단계 증거 기록을 검증한다 (Bun/TS 내장 API 전용).
 *
 *   bun check-stage-evidence.ts <evidence.json | ->  [--root DIR] [--verify-files]
 *   bun check-stage-evidence.ts hash <경로>
 *
 * 종료 코드: 위반이 없으면 0, 있으면 1, 입력을 읽지 못하면 2.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export const STAGES = ["planning", "implementation", "security", "local-run"] as const;
export const REQUIRED_COMMANDS: Record<string, string[]> = {
  planning: ["validate_storyboard.py", "check_badge_overflow.py", "check_badge_alignment.py"],
  implementation: ["pnpm build", "validate_traceability.py"],
  security: ["run_gate.py"],
  "local-run": ["serve_and_check.py"],
};
const COMMAND_ALIASES: Record<string, string[]> = {
  "validate_storyboard.py": ["validate-storyboard.ts"],
  "check_badge_overflow.py": ["check-badge-overflow.ts"],
  "check_badge_alignment.py": ["check-badge-alignment.ts"],
  "validate_traceability.py": ["validate-traceability.ts"],
  "run_gate.py": ["run-gate.ts"],
  "serve_and_check.py": ["serve-and-check.ts"],
};
const MAX_SECURITY_ATTEMPTS = 4;
const TODO_WORDS = ["추가 예정", "미구현", "TODO"];
const SHA_RE = /^[0-9a-f]{64}$/;

function collectFiles(root: string, dir: string, out: string[]): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      collectFiles(root, full, out);
    } else if (ent.isFile()) {
      out.push(relative(root, full).replaceAll("\\", "/"));
    }
  }
}

export function hashPath(target: string): string {
  const h = createHash("sha256");
  if (statSync(target).isDirectory()) {
    const files: string[] = [];
    collectFiles(target, target, files);
    files.sort();
    for (const rel of files) {
      h.update(Buffer.from(rel + "\0", "utf8"));
      h.update(readFileSync(join(target, rel)));
      h.update(Buffer.from([0]));
    }
  } else {
    h.update(readFileSync(target));
  }
  return h.digest("hex");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkEntry(i: number, e: Record<string, unknown>, errors: string[]): void {
  const stage = typeof e["stage"] === "string" ? e["stage"] : "?";
  const where = `stages[${i}] ${stage}`;
  if (typeof e["artifact"] !== "string" || !e["artifact"].trim()) {
    errors.push(`${where}: artifact 경로가 없다`);
  }
  if (typeof e["sha256"] !== "string" || !SHA_RE.test(e["sha256"])) {
    errors.push(`${where}: sha256 이 64자리 소문자 hex 가 아니다`);
  }
  let checks: unknown[] = [];
  if (!Array.isArray(e["checks"]) || e["checks"].length === 0) {
    errors.push(`${where}: checks(명령·exit code)가 비어 있다`);
  } else {
    checks = e["checks"];
  }
  for (const c of checks) {
    if (
      !isPlainObject(c) ||
      !String(c["command"] ?? "").trim() ||
      typeof c["exit_code"] !== "number" ||
      !Number.isInteger(c["exit_code"])
    ) {
      errors.push(`${where}: check 는 command 와 정수 exit_code 가 필요하다`);
    }
  }
  const text = JSON.stringify(e);
  const status = e["status"];
  if (status === "skipped") {
    errors.push(`${where}: 건너뛴 단계는 통과가 아니다 (실패로 센다)`);
  } else if (TODO_WORDS.some((w) => text.includes(w))) {
    errors.push(`${where}: 미구현·추가 예정 표기가 남아 있다`);
  } else if (status !== "pass" && status !== "fail") {
    errors.push(`${where}: status 는 pass/fail 이어야 한다`);
  }
  if (status === "pass") {
    const bad = checks.filter((c) => isPlainObject(c) && c["exit_code"] !== 0);
    if (bad.length > 0) {
      errors.push(`${where}: pass 인데 exit_code 가 0 이 아닌 명령이 있다`);
    }
    const joined = checks
      .filter((c): c is Record<string, unknown> => isPlainObject(c))
      .map((c) => String(c["command"] ?? ""))
      .join(" ");
    for (const need of REQUIRED_COMMANDS[stage] ?? []) {
      const alts = [need, ...(COMMAND_ALIASES[need] ?? [])];
      if (!alts.some((alt) => joined.includes(alt))) {
        errors.push(`${where}: 게이트 명령 ${need} 의 기록이 없다`);
      }
    }
  }
}

export function check(data: unknown): string[] {
  const errors: string[] = [];
  const entries = isPlainObject(data) ? data["stages"] : null;
  if (!Array.isArray(entries) || entries.length === 0) {
    return ["stages 목록이 없다"];
  }
  const latest: Record<string, string> = {};
  const lastIndex: Record<string, number> = {};
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const s = isPlainObject(e) ? e["stage"] : null;
    if (typeof s !== "string" || !(STAGES as readonly string[]).includes(s)) {
      errors.push(`stages[${i}]: 알 수 없는 단계 ${JSON.stringify(s)} (허용: ${STAGES.join(", ")})`);
      continue;
    }
    checkEntry(i, e as Record<string, unknown>, errors);
    const status = (e as Record<string, unknown>)["status"];
    if (status === "pass") {
      const idx = (STAGES as readonly string[]).indexOf(s);
      for (const prev of STAGES.slice(0, idx)) {
        if (latest[prev] !== "pass") {
          const why = prev in latest ? `마지막 기록이 ${latest[prev]}` : "기록이 없다";
          errors.push(`stages[${i}]: ${s} 가 pass 인데 앞 단계 ${prev} 는 ${why}`);
        }
      }
    }
    latest[s] = String(status);
    lastIndex[s] = i;
  }
  for (const s of STAGES) {
    if (!(s in latest)) {
      errors.push(`단계 ${s} 의 기록이 없다`);
    } else if (latest[s] !== "pass") {
      errors.push(`단계 ${s} 의 마지막 기록이 ${latest[s]} 이다`);
    }
  }
  const sec = entries.filter((e) => isPlainObject(e) && e["stage"] === "security").length;
  if (sec > MAX_SECURITY_ATTEMPTS) {
    errors.push(`security 기록이 ${sec}회다 — 재검증은 최대 3회(총 ${MAX_SECURITY_ATTEMPTS}회)까지다`);
  }
  const order = STAGES.filter((s) => s in lastIndex).map((s) => lastIndex[s]);
  const sorted = [...order].sort((a, b) => a - b);
  if (order.some((v, idx) => v !== sorted[idx])) {
    errors.push("단계 순서가 planning → implementation → security → local-run 이 아니다");
  }
  return errors;
}

export function verifyFiles(data: unknown, root: string): string[] {
  const errors: string[] = [];
  if (!isPlainObject(data) || !Array.isArray(data["stages"])) return errors;
  for (let i = 0; i < data["stages"].length; i++) {
    const e = data["stages"][i];
    if (!isPlainObject(e) || typeof e["artifact"] !== "string") continue;
    const p = isAbsolute(e["artifact"]) ? e["artifact"] : join(root, e["artifact"]);
    const stage = String(e["stage"] ?? "?");
    if (!existsSync(p)) {
      errors.push(`stages[${i}] ${stage}: artifact ${e["artifact"]} 가 없다`);
    } else if (hashPath(p) !== e["sha256"]) {
      errors.push(`stages[${i}] ${stage}: artifact 내용이 기록된 sha256 과 다르다`);
    }
  }
  return errors;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function evaluate(argv: string[], stdinText?: string): RunResult {
  if (argv[0] === "hash") {
    if (argv.length !== 2 || !existsSync(argv[1])) {
      return {
        code: 2,
        stdout: "",
        stderr: "사용법: check-stage-evidence.ts hash <존재하는 경로>\n",
      };
    }
    return { code: 0, stdout: hashPath(argv[1]) + "\n", stderr: "" };
  }
  let evidence: string | null = null;
  let root = ".";
  let doVerify = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" && i + 1 < argv.length) {
      root = argv[++i];
    } else if (a === "--verify-files") {
      doVerify = true;
    } else if (a === "-h" || a === "--help") {
      return {
        code: 0,
        stdout: "사용: bun check-stage-evidence.ts <evidence.json | -> [--root DIR] [--verify-files]\n",
        stderr: "",
      };
    } else if (a.startsWith("-") && a !== "-") {
      return { code: 2, stdout: "", stderr: `알 수 없는 인자: ${a}\n` };
    } else if (evidence === null) {
      evidence = a;
    } else {
      return { code: 2, stdout: "", stderr: `인자가 너무 많다: ${a}\n` };
    }
  }
  if (evidence === null) {
    return { code: 2, stdout: "", stderr: "증거 기록 파일 인자가 없다\n" };
  }
  let data: unknown;
  try {
    const raw =
      evidence === "-" ? (stdinText ?? readFileSync(0, "utf8")) : readFileSync(evidence, "utf8");
    data = JSON.parse(raw);
  } catch (e) {
    return { code: 2, stdout: "", stderr: `오류: 증거 기록을 읽지 못했다 (${String(e)})\n` };
  }
  const errors = check(data);
  if (doVerify) {
    errors.push(...verifyFiles(data, root));
  }
  const lines = errors.map((e) => `위반: ${e}`);
  lines.push(`위반 ${errors.length}건`);
  return { code: errors.length > 0 ? 1 : 0, stdout: lines.join("\n") + "\n", stderr: "" };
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
