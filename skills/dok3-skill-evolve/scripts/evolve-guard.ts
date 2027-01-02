#!/usr/bin/env bun
/**
 * dok3-skill-evolve 의 기계적 게이트 (Bun/TS 내장 API 전용).
 *
 *   evolve-guard.ts clean    [--repo DIR]
 *   evolve-guard.ts check    <스킬명> [--repo DIR] [--base REF] [--require-section] [--allow-removal]
 *   evolve-guard.ts verify   <스킬명> [--repo DIR] [--test-cmd CMD]
 *   evolve-guard.ts rollback <스킬명> [--repo DIR]
 *
 * 종료 코드: 0 통과, 1 규칙 위반·테스트 실패, 2 사용 오류(스킬이 없음, git 저장소가 아님 등).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const WARN_HEAD = /^#{2,3}\s+Learned warnings\s*$/m;
const WARN_LINE = /^- \((\d{4}-\d{2}-\d{2})\) \S/;
// 이모지만 잡는다. 화살표·체크(U+2713)·케밥 같은 타이포그래피 문자는 허용한다.
const EMOJI =
  /[\u{1F000}-\u{1FAFF}\u2600-\u26FF\u2705\u2728\u274C\u274E\u2753-\u2755\u2757\u2795-\u2797\u27B0\u27BF\u2B50\u2B55\uFE0F]/u;

const SKILL_DIRS = [
  ".claude/skills",
  "presets/skills/personal/.claude/skills",
  ".agents/skills",
  "skills",
];
const DEFAULT_TEST_CMDS = [
  "scripts/dev/run-skill-tests.sh",
  "scripts/run-skill-tests.sh",
  "scripts/run_tests.sh",
];

class UsageError extends Error {}

function git(repo: string, ...args: string[]) {
  return Bun.spawnSync(["git", "-C", repo, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

function toPosixRel(repo: string, file: string): string {
  return relative(repo, file).replaceAll("\\", "/");
}

function skillFile(repo: string, skill: string): string {
  if (!NAME_RE.test(skill)) {
    throw new UsageError(`스킬 이름이 올바르지 않다: ${JSON.stringify(skill)}`);
  }
  for (const d of SKILL_DIRS) {
    const f = join(repo, d, skill, "SKILL.md");
    if (existsSync(f) && statSync(f).isFile()) {
      return f;
    }
  }
  throw new UsageError(`${skill}/SKILL.md 가 없다 (${SKILL_DIRS.join(", ")} 에서 찾음)`);
}

function isValidIsoDate(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function frontmatterKeys(text: string): Record<string, string> | null {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || lines[0].trim() !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  const fm: Record<string, string> = {};
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
    if (m) fm[m[1]] = m[2].trim();
  }
  return fm;
}

function warningsSection(text: string): string[] | null {
  const m = WARN_HEAD.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const nxt = /^#{1,3}\s/m.exec(rest);
  const block = nxt ? rest.slice(0, nxt.index) : rest;
  return block.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
}

export interface CheckOptions {
  requireSection?: boolean;
  allowRemoval?: boolean;
}

export function checkText(
  skill: string,
  text: string,
  baseText: string | null = null,
  opts: CheckOptions = {},
): string[] {
  const problems: string[] = [];
  const fm = frontmatterKeys(text);
  if (fm === null) {
    problems.push("frontmatter 가 없거나 닫히지 않았다");
  } else {
    const kept = new Set<string>(
      baseText !== null ? Object.keys(frontmatterKeys(baseText) ?? {}) : [],
    );
    const extra = Object.keys(fm)
      .filter((k) => k !== "name" && k !== "description" && !kept.has(k))
      .sort();
    if (extra.length > 0) {
      problems.push(`frontmatter 에 허용되지 않은 키: ${extra.join(", ")}`);
    }
    if (fm["name"] !== skill) {
      problems.push(`name 이 디렉터리명과 다르다: ${JSON.stringify(fm["name"] ?? null)}`);
    }
    if (!fm["description"]) {
      problems.push("description 이 비어 있다");
    }
  }
  const allLines = text.split(/\r?\n/);
  for (let i = 0; i < allLines.length; i++) {
    if (EMOJI.test(allLines[i])) {
      problems.push(`${i + 1}행: 이모지 사용 금지`);
    }
  }
  const lines = warningsSection(text);
  if (lines === null) {
    if (opts.requireSection) {
      problems.push("Learned warnings 섹션이 없다");
    }
    return problems;
  }
  for (const ln of lines) {
    if (ln.startsWith(" ") || ln.startsWith("\t")) continue;
    const m = WARN_LINE.exec(ln);
    if (!m) {
      problems.push(`경고 줄이 \`- (YYYY-MM-DD) ...\` 형식이 아니다: ${ln.slice(0, 40)}`);
      continue;
    }
    if (!isValidIsoDate(m[1])) {
      problems.push(`경고 날짜가 달력에 없다: ${m[1]}`);
    }
  }
  if (baseText !== null && !opts.allowRemoval) {
    const before = warningsSection(baseText) ?? [];
    for (const ln of before) {
      if (!lines.includes(ln)) {
        problems.push(`기존 경고가 사라졌다: ${ln.slice(0, 40)}`);
      }
    }
  }
  return problems;
}

function splitCommand(cmd: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let inToken = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        args.push(cur);
        cur = "";
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) args.push(cur);
  return args;
}

function cmdClean(repo: string): number {
  const r = git(repo, "status", "-s");
  if (r.exitCode !== 0) {
    throw new UsageError("git 저장소가 아니다");
  }
  const out = r.stdout.toString();
  if (out.trim().length > 0) {
    process.stdout.write("워킹 트리가 깨끗하지 않다:\n" + out.trimEnd() + "\n");
    return 1;
  }
  process.stdout.write("워킹 트리 깨끗함\n");
  return 0;
}

function cmdCheck(
  repo: string,
  skill: string,
  base: string,
  requireSection: boolean,
  allowRemoval: boolean,
): number {
  const f = skillFile(repo, skill);
  const rel = toPosixRel(repo, f);
  const shown = git(repo, "show", `${base}:${rel}`);
  const baseText = shown.exitCode === 0 ? shown.stdout.toString() : null;
  const problems = checkText(skill, readFileSync(f, "utf8"), baseText, {
    requireSection,
    allowRemoval,
  });
  for (const p of problems) {
    process.stdout.write(`위반: ${p}\n`);
  }
  if (problems.length === 0) {
    process.stdout.write(
      "규칙 위반 없음" + (baseText !== null ? "" : " (base 가 없어 경고 보존은 건너뜀)") + "\n",
    );
  }
  return problems.length > 0 ? 1 : 0;
}

function cmdRollback(repo: string, skill: string): number {
  const f = skillFile(repo, skill);
  const rel = toPosixRel(repo, f);
  const r = git(repo, "restore", "--", rel);
  if (r.exitCode !== 0) {
    process.stderr.write(r.stderr.toString().trim() + "\n");
    return 2;
  }
  process.stdout.write(`되돌림: ${rel}\n`);
  return 0;
}

function cmdVerify(repo: string, skill: string, testCmd: string | null): number {
  const f = skillFile(repo, skill);
  let cmd = testCmd;
  if (cmd === null) {
    const found =
      DEFAULT_TEST_CMDS.find((c) => {
        const p = join(repo, c);
        return existsSync(p) && statSync(p).isFile();
      }) ?? DEFAULT_TEST_CMDS[0];
    cmd = "./" + found;
  }
  const argv = splitCommand(cmd);
  if (argv.length === 0) {
    throw new UsageError(`테스트 실행기를 실행하지 못했다: ${cmd} (empty command)`);
  }
  let res;
  try {
    res = Bun.spawnSync(argv, {
      cwd: repo,
      stdout: "inherit",
      stderr: "inherit",
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new UsageError(`테스트 실행기를 실행하지 못했다: ${cmd} (${msg})`);
  }
  if (res.exitCode === 0) {
    process.stdout.write("테스트 통과\n");
    return 0;
  }
  const rel = toPosixRel(repo, f);
  process.stdout.write(`테스트 실패 (exit ${res.exitCode}) — ${rel} 만 되돌린다\n`);
  cmdRollback(repo, skill);
  return 1;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const cmd = argv[0];
  if (!cmd || !["clean", "check", "verify", "rollback"].includes(cmd)) {
    process.stderr.write("사용법: evolve-guard.ts <clean|check|verify|rollback> ...\n");
    return 2;
  }
  let repoArg = ".";
  let skill: string | null = null;
  let base = "HEAD";
  let requireSection = false;
  let allowRemoval = false;
  let testCmd: string | null = null;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && i + 1 < argv.length) {
      repoArg = argv[++i];
    } else if (cmd === "check" && a === "--base" && i + 1 < argv.length) {
      base = argv[++i];
    } else if (cmd === "check" && a === "--require-section") {
      requireSection = true;
    } else if (cmd === "check" && a === "--allow-removal") {
      allowRemoval = true;
    } else if (cmd === "verify" && a === "--test-cmd" && i + 1 < argv.length) {
      testCmd = argv[++i];
    } else if (cmd !== "clean" && skill === null && !a.startsWith("--")) {
      skill = a;
    } else {
      process.stderr.write(`알 수 없는 인자: ${a}\n`);
      return 2;
    }
  }

  const repo = resolve(repoArg);
  try {
    if (cmd === "clean") return cmdClean(repo);
    if (skill === null) {
      throw new UsageError("스킬 이름이 필요하다");
    }
    if (cmd === "check") return cmdCheck(repo, skill, base, requireSection, allowRemoval);
    if (cmd === "rollback") return cmdRollback(repo, skill);
    return cmdVerify(repo, skill, testCmd);
  } catch (e) {
    process.stderr.write((e instanceof Error ? e.message : String(e)) + "\n");
    return 2;
  }
}

if (import.meta.main) {
  process.exit(main());
}
