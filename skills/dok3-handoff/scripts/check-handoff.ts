#!/usr/bin/env bun
/**
 * 핸드오프 본문·포인터가 SKILL.md 의 형식을 지키는지 검사한다 (Bun/TS 내장 API 전용).
 *
 *   bun check-handoff.ts <파일 | ->
 *   bun check-handoff.ts HANDOFF.md --as-file
 *   bun check-handoff.ts <본문> --verify-git <레포>
 *   bun check-handoff.ts HANDOFF.yaml --yaml
 *   bun check-handoff.ts HANDOFF.yaml --yaml --pair HANDOFF.md
 *
 * 종료 코드: 위반이 없으면 0, 있으면 1, 입력·git 을 쓸 수 없으면 2.
 */
import { readFileSync } from "node:fs";

const TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/;
const SECTIONS = ["지금 어디까지", "검증 결과 (원문)", "실행 중인 것", "미결 판단", "다음에 칠 명령", "함정"];
const FIELDS = ["이슈", "작성", "작업 이슈/PR", "브랜치", "HEAD"];
const POINTER_FIELDS = ["현재 핸드오프", "작성", "요약", "전체 목록"];
const PLACEHOLDER = /<[^<>\n]*[가-힣][^<>\n]*>|<(?:YYYY[^<>\n]*|sha|branch|path|command|URL|N|M)>/;
const YAML_REQUIRED = ["schema_version", "meta", "state", "last_verification", "next_steps"];
const YAML_META = ["written_at", "branch", "head"];
const YAML_SECTION = "기계 판독용 상태";
const YAML_KEY = /^(\s*)(?:-\s+)?([A-Za-z_][\w-]*):(?:\s+(.*?))?\s*$/;
const YAML_TOP = /^([A-Za-z_][\w-]*):(?:\s|$)/;
const VERSION_KEY = /version|release|revision|tag/i;

const YAML_COERCED: Array<[RegExp, string, RegExp | null]> = [
  [/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}.*)?$/, "날짜·시각", null],
  [/^[-+]?\d+\.\d+$/, "소수(버전 번호가 깨진다)", VERSION_KEY],
  [/^(?:yes|no|on|off|y|n)$/i, "불리언", null],
];

const SECRETS: Array<[string, RegExp]> = [
  ["glpat", /glpat-[A-Za-z0-9_-]{8,}/],
  ["ghp", /gh[pousr]_[A-Za-z0-9]{16,}/],
  ["github_pat", /github_pat_[A-Za-z0-9_]{16,}/],
  ["sk-key", /sk-[A-Za-z0-9]{20}/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer", /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/],
  ["url-credentials", /:\/\/[^/\s:@<$]+:[^/\s@<$]+@/],
  ["password/token/secret", /(?:password|secret|token)\s*[:=]\s*[^<$(\s`"']/i],
];

const EN_FIELDS: Record<string, string> = {
  Issue: "이슈",
  Written: "작성",
  "Work issue/PR": "작업 이슈/PR",
  Branch: "브랜치",
  "Current handoff": "현재 핸드오프",
  Summary: "요약",
  "Full list": "전체 목록",
};

const EN_SECTIONS: Record<string, string> = {
  "Where things stand": "지금 어디까지",
  "Verification results (raw)": "검증 결과 (원문)",
  "Currently running": "실행 중인 것",
  "Open decisions": "미결 판단",
  "Next command to run": "다음에 칠 명령",
  Gotchas: "함정",
  "Machine-readable state": YAML_SECTION,
};

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EN_FIELD_RE = new RegExp(
  `^- (${Object.keys(EN_FIELDS)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|")}):`,
);

function normalize(lines: string[]): string[] {
  const out: string[] = [];
  let fence = false;
  for (let line of lines) {
    if (line.startsWith("```")) fence = !fence;
    if (!fence) {
      const m = EN_FIELD_RE.exec(line);
      if (m) {
        line = `- ${EN_FIELDS[m[1]]}:${line.slice(m[0].length)}`;
      } else if (line.startsWith("## ") && line.slice(3).trim() in EN_SECTIONS) {
        line = `## ${EN_SECTIONS[line.slice(3).trim()]}`;
      }
    }
    out.push(line);
  }
  return out;
}

type FieldMap = Record<string, [number, string]>;

function fields(lines: string[], names: string[]): FieldMap {
  const re = new RegExp(`^- (${names.map(escapeRegex).join("|")}):\\s*(.*)$`);
  const out: FieldMap = {};
  for (let idx = 0; idx < lines.length; idx++) {
    const m = re.exec(lines[idx]);
    if (m && !(m[1] in out)) {
      out[m[1]] = [idx + 1, m[2].trim()];
    }
  }
  return out;
}

function sections(lines: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let cur: string | null = null;
  let fence = false;
  for (const line of lines) {
    if (line.startsWith("```")) fence = !fence;
    if (!fence && line.startsWith("## ")) {
      cur = line.slice(3).trim();
      out[cur] = [];
    } else if (cur !== null) {
      out[cur].push(line);
    }
  }
  return out;
}

function fenced(body: string[]): string[][] {
  const blocks: string[][] = [];
  let cur: string[] | null = null;
  for (const line of body) {
    if (line.startsWith("```")) {
      if (cur === null) {
        cur = [];
      } else {
        blocks.push(cur);
        cur = null;
      }
    } else if (cur !== null) {
      cur.push(line);
    }
  }
  return blocks;
}

function common(lines: string[], errors: string[]): void {
  for (let idx = 0; idx < lines.length; idx++) {
    const i = idx + 1;
    const line = lines[idx];
    for (const [name, rx] of SECRETS) {
      if (rx.test(line)) {
        errors.push(`줄 ${i}: 시크릿 모양 [${name}] — 값은 출력하지 않는다. 키 이름까지만 적는다`);
      }
    }
    if (ISO.test(line)) {
      errors.push(`줄 ${i}: ISO 8601 시각(T·Z·+09:00)은 쓰지 않는다 — YYYY-MM-DD HH:MM:SS.mmm`);
    }
    if (PLACEHOLDER.test(line)) {
      errors.push(`줄 ${i}: 템플릿 자리표시자가 남아 있다`);
    }
  }
}

function checkBody(lines: string[], errors: string[]): FieldMap {
  const f = fields(lines, FIELDS);
  for (const name of FIELDS) {
    if (!(name in f) || !f[name][1]) {
      errors.push(`필드 \`${name}\` 이 없거나 비어 있다`);
    }
  }
  if (f["작성"]?.[1] && !TS.test(f["작성"][1])) {
    errors.push(`줄 ${f["작성"][0]}: 작성 시각이 YYYY-MM-DD HH:MM:SS.mmm 형식이 아니다`);
  }
  if (f["이슈"]?.[1] && !/^(https?:\/\/|없음)/.test(f["이슈"][1])) {
    errors.push(`줄 ${f["이슈"][0]}: 이슈는 URL 이거나 "없음 — 이 파일이 원본" 이어야 한다`);
  }
  if (f["이슈"]?.[1]?.startsWith("없음") && !f["이슈"][1].includes("이 파일이 원본")) {
    errors.push(`줄 ${f["이슈"][0]}: 파일 모드는 "없음 — 이 파일이 원본" 으로 적는다`);
  }
  if (f["작업 이슈/PR"]?.[1] && !/(#\d+|없음)/.test(f["작업 이슈/PR"][1])) {
    errors.push(`줄 ${f["작업 이슈/PR"][0]}: 작업 이슈/PR 에 #번호 또는 없음이 필요하다`);
  }
  if (f["브랜치"]?.[1] && !/(`[^`\s]+`|없음)/.test(f["브랜치"][1])) {
    errors.push(`줄 ${f["브랜치"][0]}: 브랜치를 백틱으로 적는다`);
  }
  if (f["HEAD"]?.[1] && !/`[0-9a-f]{7,40}`/.test(f["HEAD"][1])) {
    errors.push(`줄 ${f["HEAD"][0]}: HEAD 는 백틱 안의 커밋 해시(7~40자리)여야 한다`);
  }
  const secs = sections(lines);
  for (const name of SECTIONS) {
    if (!(name in secs)) {
      errors.push(`섹션 \`## ${name}\` 이 없다`);
    } else if (!secs[name].some((l) => l.trim().length > 0)) {
      errors.push(`섹션 \`## ${name}\` 이 비어 있다`);
    }
  }
  if ("검증 결과 (원문)" in secs) {
    const blocks = fenced(secs["검증 결과 (원문)"]);
    if (blocks.length === 0 || !blocks.some((b) => b.some((l) => l.trim().length > 0))) {
      errors.push('`검증 결과 (원문)` 에 코드블록 원문이 없다 (안 돌렸으면 "안 돌림" 이라고 적는다)');
    }
  }
  if ("다음에 칠 명령" in secs) {
    const cmds = fenced(secs["다음에 칠 명령"]).flat();
    if (!cmds.some((l) => /^\s*cd\s+(\/|~)/.test(l))) {
      errors.push("`다음에 칠 명령` 은 절대경로 `cd` 로 실행 디렉터리를 포함해야 한다");
    }
  }
  return f;
}

function plainScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (`"'[{|>&*!#-`.includes(trimmed[0]) && !/^-\d/.test(trimmed)) return null;
  const val = trimmed.split(/\s+#/, 1)[0].trim();
  return val || null;
}

function topBlocks(lines: string[]): Record<string, [number, Array<[number, string]>]> {
  const out: Record<string, [number, Array<[number, string]>]> = {};
  let cur: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = YAML_TOP.exec(line);
    if (m) {
      cur = m[1];
      if (!(cur in out)) out[cur] = [i, []];
    } else if (cur !== null) {
      out[cur][1].push([i, line]);
    }
  }
  return out;
}

function yamlValue(entries: Array<[number, string]>, key: string): [number, string] | null {
  for (const [i, line] of entries) {
    const m = YAML_KEY.exec(line);
    if (m && m[2] === key && m[3]) {
      return [i, m[3].trim().replace(/^["']|["']$/g, "")];
    }
  }
  return null;
}

function listItems(body: string[]): string[][] {
  let indent: string | null = null;
  for (const l of body) {
    const m = /^(\s*)-\s/.exec(l);
    if (m) {
      indent = m[1];
      break;
    }
  }
  if (indent === null) return [];
  const itemRe = new RegExp(`^${escapeRegex(indent)}-\\s`);
  const items: string[][] = [];
  for (const line of body) {
    if (itemRe.test(line)) {
      items.push([line]);
    } else if (items.length > 0) {
      items[items.length - 1].push(line);
    }
  }
  return items;
}

function checkYaml(lines: string[], errors: string[], offset = 0): Record<string, string> {
  const at = (i: number) => i + offset + 1;
  const blocks = topBlocks(lines);
  for (const key of YAML_REQUIRED) {
    if (!(key in blocks)) {
      errors.push(`yaml: 최상위 키 \`${key}\` 가 없다`);
    }
  }
  const seen: Record<string, number> = {};
  for (let i = 0; i < lines.length; i++) {
    const t = YAML_TOP.exec(lines[i]);
    if (t) {
      if (t[1] in seen) {
        errors.push(
          `줄 ${at(i)}: 최상위 키 \`${t[1]}\` 가 줄 ${at(seen[t[1]])} 에 이어 또 나온다 — 파서는 마지막 값을 쓴다`,
        );
      } else {
        seen[t[1]] = i;
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^ *\t/.test(line)) {
      errors.push(`줄 ${at(i)}: YAML 은 탭 들여쓰기를 쓰지 않는다`);
    }
    const m = YAML_KEY.exec(line);
    const key = m ? m[2] : "";
    let raw: string | null = m && m[3] !== undefined ? m[3] : null;
    if (raw === null) {
      const m2 = /^\s*-\s+(.+?)\s*$/.exec(line);
      raw = m2 && !m ? m2[1] : null;
    }
    const value = raw !== null ? plainScalar(raw) : null;
    if (value !== null) {
      for (const [rx, what, onlyKeys] of YAML_COERCED) {
        if (rx.test(value) && (onlyKeys === null || onlyKeys.test(key))) {
          errors.push(
            `줄 ${at(i)}: 따옴표 없는 값 \`${value}\` 는 YAML 이 ${what}(으)로 바꾼다 — 문자열은 따옴표로 감싼다`,
          );
          break;
        }
      }
    }
  }
  if ("schema_version" in blocks) {
    const i = blocks["schema_version"][0];
    if (!/^schema_version:\s+(["']).+\1\s*$/.test(lines[i])) {
      errors.push(`줄 ${at(i)}: schema_version 은 따옴표로 감싼 문자열이다 (예: "1")`);
    }
  }
  const meta: Record<string, string> = {};
  if ("meta" in blocks) {
    const entries = blocks["meta"][1];
    for (const key of YAML_META) {
      const got = yamlValue(entries, key);
      if (got === null) {
        errors.push(`yaml: meta.${key} 가 없거나 비어 있다`);
      } else {
        meta[key] = got[1];
      }
    }
    for (const key of YAML_META) {
      const keyRe = new RegExp(`^\\s+${key}:\\s`);
      if (entries.filter(([, l]) => keyRe.test(l)).length > 1) {
        errors.push(`yaml: meta.${key} 가 두 번 나온다 — 파서는 마지막 값을 쓴다`);
      }
    }
    const headLine = entries.find(([, l]) => /^\s+head:\s/.test(l))?.[1] ?? "";
    if (headLine && !/^\s+head:\s+(["']).+\1\s*$/.test(headLine)) {
      errors.push("yaml: meta.head 는 따옴표로 감싼다 — 숫자만 있는 짧은 해시는 정수로 바뀐다");
    }
    if ("written_at" in meta && !TS.test(meta["written_at"])) {
      errors.push("yaml: meta.written_at 이 YYYY-MM-DD HH:MM:SS.mmm 형식이 아니다");
    }
  }
  if ("last_verification" in blocks) {
    const results = blocks["last_verification"][1].filter(([, l]) =>
      /^\s*(?:-\s+)?result:\s+\S/.test(l),
    );
    if (results.length === 0) {
      errors.push('yaml: last_verification 에 result 가 없다 (안 돌렸으면 "안 돌림" 이라고 적는다)');
    }
  }
  if ("next_steps" in blocks) {
    const items = listItems(blocks["next_steps"][1].map(([, l]) => l));
    if (items.length === 0) {
      errors.push(
        "yaml: next_steps 에 항목이 없다 — 다음에 할 일이 없으면 핸드오프를 쓰지 않는다 (목록은 `- ` 블록 스타일로 적는다)",
      );
    }
    for (let n = 0; n < items.length; n++) {
      const item = items[n];
      for (const [key, what] of [
        ["do", "할 일"],
        ["check", "대조할 명령"],
      ] as const) {
        const re = new RegExp(`^\\s*(?:-\\s+)?${key}:\\s+\\S`);
        if (!item.some((l) => re.test(l))) {
          errors.push(`yaml: next_steps[${n}] 에 \`${key}\`(${what})가 없다 — 항목마다 do 와 check 가 있어야 한다`);
        }
      }
    }
  }

  let data: unknown;
  try {
    data = Bun.YAML.parse(lines.join("\n"));
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).split(/\r?\n/, 1)[0];
    errors.push(`yaml: 파싱 실패 (${msg})`);
    return meta;
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const m = (data as Record<string, unknown>)["meta"];
    if (m && typeof m === "object" && !Array.isArray(m)) {
      for (const [key, v] of Object.entries(m)) {
        if (YAML_META.includes(key) && typeof v !== "string") {
          errors.push(`yaml: meta.${key} 가 문자열이 아니다 (${typeof v}) — 따옴표로 감싼다`);
        }
      }
    }
  }
  return meta;
}

function yamlBlock(lines: string[]): [number, string[]] | null {
  let inSection = false;
  let start: number | null = null;
  let cur: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      line.startsWith("```") &&
      start === null &&
      inSection &&
      (line.trim() === "```yaml" || line.trim() === "```yml")
    ) {
      start = i + 1;
      cur = [];
    } else if (line.startsWith("```") && start !== null) {
      return [start, cur];
    } else if (start !== null) {
      cur.push(line);
    } else if (line.startsWith("## ")) {
      inSection = line.slice(3).trim() === YAML_SECTION;
    }
  }
  return null;
}

function checkPair(mdLines: string[], meta: Record<string, string>, errors: string[]): void {
  const f = fields(mdLines, FIELDS);
  const mdBranch = /`([^`\s]+)`/.exec(f["브랜치"]?.[1] ?? "");
  const mdHead = /`([0-9a-f]{7,40})`/.exec(f["HEAD"]?.[1] ?? "");
  const pairs: Array<[string, string, string | undefined, string]> = [
    ["작성", f["작성"]?.[1] ?? "", meta["written_at"], "written_at"],
    ["브랜치", mdBranch ? mdBranch[1] : "", meta["branch"], "branch"],
    ["HEAD", mdHead ? mdHead[1] : "", meta["head"], "head"],
  ];
  for (const [name, mdV, yV, key] of pairs) {
    if (
      mdV &&
      yV &&
      mdV !== yV &&
      !(name === "HEAD" && (mdV.startsWith(yV) || yV.startsWith(mdV)))
    ) {
      errors.push(
        `HANDOFF.md 의 ${name}(${mdV}) 과 HANDOFF.yaml 의 meta.${key}(${yV}) 가 다르다 — 둘은 함께 갱신한다`,
      );
    }
  }
}

function checkPointer(lines: string[], errors: string[]): void {
  const f = fields(lines, POINTER_FIELDS);
  for (const name of POINTER_FIELDS) {
    if (!(name in f) || !f[name][1]) {
      errors.push(`포인터 필드 \`${name}\` 이 없거나 비어 있다`);
    }
  }
  for (const name of ["현재 핸드오프", "전체 목록"]) {
    if (f[name]?.[1] && !/https?:\/\//.test(f[name][1])) {
      errors.push(`줄 ${f[name][0]}: \`${name}\` 는 URL 이어야 한다`);
    }
  }
  if (f["작성"]?.[1] && !TS.test(f["작성"][1])) {
    errors.push(`줄 ${f["작성"][0]}: 작성 시각이 YYYY-MM-DD HH:MM:SS.mmm 형식이 아니다`);
  }
  for (let idx = 0; idx < lines.length; idx++) {
    const i = idx + 1;
    const line = lines[idx];
    if (line.startsWith("```")) {
      errors.push(`줄 ${i}: 포인터에 코드블록을 두지 않는다 — 본문은 이슈에 있다`);
    } else if (line.startsWith("## ")) {
      errors.push(`줄 ${i}: 포인터에 본문 섹션(\`${line.trim()}\`)을 두지 않는다 — 본문은 이슈에 있다`);
    }
  }
  if (lines.filter((l) => l.trim().length > 0).length > 15) {
    errors.push("포인터가 15줄을 넘는다 — URL·시각·요약·목록 링크만 남긴다");
  }
}

function git(repo: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    const lines = r.stderr.toString().trim().split(/\r?\n/).filter(Boolean);
    throw new Error(lines.at(-1) ?? "git 실패");
  }
  return r.stdout.toString().trim();
}

function gitOk(repo: string, ...args: string[]): boolean {
  return (
    Bun.spawnSync(["git", "-C", repo, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    }).exitCode === 0
  );
}

function verifyGit(f: FieldMap, repo: string, errors: string[], warnings: string[]): void {
  git(repo, "rev-parse", "--git-dir");
  const bm = /`([^`\s]+)`/.exec(f["브랜치"]?.[1] ?? "");
  const hm = /`([0-9a-f]{7,40})`/.exec(f["HEAD"]?.[1] ?? "");
  if (!bm || !hm) {
    errors.push("--verify-git: 브랜치·HEAD 를 본문에서 읽지 못했다");
    return;
  }
  const branch = bm[1];
  const sha = hm[1];
  if (!gitOk(repo, "cat-file", "-e", `${sha}^{commit}`)) {
    errors.push(`기록한 HEAD ${sha} 커밋이 이 레포에 없다`);
    return;
  }
  let tip: string | null = null;
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if (gitOk(repo, "rev-parse", "--verify", "-q", ref)) {
      tip = git(repo, "rev-parse", ref);
      break;
    }
  }
  if (tip === null) {
    errors.push(`기록한 브랜치 ${branch} 가 로컬·origin 어디에도 없다`);
    return;
  }
  if (tip.startsWith(sha)) return;
  if (gitOk(repo, "merge-base", "--is-ancestor", sha, tip)) {
    const n = git(repo, "rev-list", "--count", `${sha}..${tip}`);
    warnings.push(`브랜치 ${branch} 가 기록한 HEAD 보다 ${n}커밋 앞서 있다 — 기록이 낡았다`);
  } else {
    errors.push(`기록한 HEAD ${sha} 가 브랜치 ${branch} 의 조상이 아니다 (되감겼거나 갈라졌다)`);
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function evaluate(argv: string[], stdinText?: string): RunResult {
  let file: string | null = null;
  let asFile = false;
  let verifyGitRepo: string | null = null;
  let yamlMode = false;
  let pairPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--as-file") {
      asFile = true;
    } else if (a === "--verify-git" && i + 1 < argv.length) {
      verifyGitRepo = argv[++i];
    } else if (a === "--yaml") {
      yamlMode = true;
    } else if (a === "--pair" && i + 1 < argv.length) {
      pairPath = argv[++i];
    } else if (a === "-h" || a === "--help") {
      return {
        code: 0,
        stdout: "사용: bun check-handoff.ts <파일 | -> [--as-file] [--verify-git REPO] [--yaml] [--pair HANDOFF_MD]\n",
        stderr: "",
      };
    } else if (a.startsWith("-") && a !== "-") {
      return { code: 2, stdout: "", stderr: `알 수 없는 인자: ${a}\n` };
    } else if (file === null) {
      file = a;
    } else {
      return { code: 2, stdout: "", stderr: `인자가 너무 많다: ${a}\n` };
    }
  }
  if (file === null) {
    return { code: 2, stdout: "", stderr: "검사할 파일 인자가 없다\n" };
  }

  let text: string;
  try {
    text = file === "-" ? (stdinText ?? readFileSync(0, "utf8")) : readFileSync(file, "utf8");
  } catch (e) {
    return { code: 2, stdout: "", stderr: `오류: 입력을 읽지 못했다 (${String(e)})\n` };
  }

  const lines = normalize(text.split(/\r?\n/));
  const errors: string[] = [];
  const warnings: string[] = [];
  const first = lines.find((l) => l.trim().length > 0) ?? "";
  let f: FieldMap = {};

  if (!text.trim()) {
    errors.push("내용이 비어 있다");
  } else if (yamlMode) {
    const meta = checkYaml(lines, errors);
    common(lines, errors);
    f =
      Object.keys(meta).length === YAML_META.length
        ? { 브랜치: [0, `\`${meta["branch"]}\``], HEAD: [0, `\`${meta["head"]}\``] }
        : {};
    if (pairPath) {
      try {
        const pairLines = normalize(readFileSync(pairPath, "utf8").split(/\r?\n/));
        checkPair(pairLines, meta, errors);
      } catch (e) {
        return { code: 2, stdout: "", stderr: `오류: 짝 파일을 읽지 못했다 (${String(e)})\n` };
      }
    }
  } else if (first.startsWith("# HANDOFF (포인터)")) {
    checkPointer(lines, errors);
    common(lines, errors);
  } else {
    if (!/^#{1,2} (HANDOFF — |착수 메모 — )/.test(first)) {
      errors.push("첫 제목이 `# HANDOFF — <요약>` 또는 `## 착수 메모 — <날짜>` 가 아니다");
    }
    f = checkBody(lines, errors);
    common(lines, errors);
    const block = yamlBlock(lines);
    if (block) {
      checkPair(lines, checkYaml(block[1], errors, block[0]), errors);
    } else if (YAML_SECTION in sections(lines)) {
      errors.push(`\`## ${YAML_SECTION}\` 섹션에 닫힌 \`\`\`yaml 블록이 없다 — 블록을 채우거나 섹션을 지운다`);
    }
    if (asFile && f["이슈"]?.[1]?.startsWith("http")) {
      errors.push("트래커 이슈가 있는데 HANDOFF.md 에 본문이 있다 — 인프라가 있으면 포인터만 둔다");
    }
  }

  if (verifyGitRepo) {
    try {
      verifyGit(f, verifyGitRepo, errors, warnings);
    } catch (e) {
      return { code: 2, stdout: "", stderr: `오류: git 대조를 하지 못했다 (${String(e)})\n` };
    }
  }

  const outLines: string[] = [];
  for (const e of errors) outLines.push(`위반: ${e}`);
  for (const w of warnings) outLines.push(`경고: ${w}`);
  outLines.push(`위반 ${errors.length}건, 경고 ${warnings.length}건`);
  return {
    code: errors.length > 0 ? 1 : 0,
    stdout: outLines.join("\n") + "\n",
    stderr: "",
  };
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
