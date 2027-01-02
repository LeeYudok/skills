#!/usr/bin/env bun
/**
 * SKILL.md 의 TypeScript·Bun 단언을 실제 도구로 재현한다.
 *
 *   bun .claude/skills/dok3-typescript/scripts/verify-typescript-claims.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type Obs = Record<string, any>;

export const PINNED = { typescript: "7.0.2" };
const BUN = Bun.which("bun");
const NODE = Bun.which("node");
const NPM = Bun.which("npm");
let cachedWorkdir: string | null = null;
let tempWorkdir: string | null = null;

const BAD = 'const n: number = "x";\nconsole.log(typeof n);\n';
const CAST = 'const r = JSON.parse(`{"a":"x"}`) as { a: number };\nconsole.log(typeof r.a);\n';
const NONNULL = 'const m = new Map<string, string>();\nconsole.log(m.get("k")!.length);\n';
const EXACT = 'type T = { a?: number };\nconst t: T = { a: undefined };\nconsole.log("a" in t);\n';
const INDEX = "const xs: number[] = [];\nconsole.log(xs[0].toFixed());\n";
const BUNAPI = "console.log(typeof Bun.file);\n";
const EMPTY = `const res = new Response("", { status: 200 });
let parsed = "parsed";
try { await res.json(); } catch (e) { parsed = (e as Error).name; }
console.log(JSON.stringify({ ok: res.ok, parsed }));
`;
const RACE = `const delays = [30, 5];
const request = (i: number) => new Promise<string>((r) => setTimeout(() => r(\`r\${i}\`), delays[i]));
let naive = "";
await Promise.all([0, 1].map((i) => request(i).then((v) => { naive = v; })));
let gen = 0;
let guarded = "";
await Promise.all([0, 1].map((i) => { const mine = ++gen; return request(i).then((v) => { if (mine === gen) guarded = v; }); }));
console.log(JSON.stringify({ naive, guarded }));
`;
const ABORT = `const server = Bun.serve({ port: 0, fetch: async () => { await Bun.sleep(300); return new Response("late"); } });
const ac = new AbortController();
const pending = fetch(\`http://127.0.0.1:\${server.port}/\`, { signal: ac.signal });
setTimeout(() => ac.abort(), 20);
let name = "resolved";
try { await pending; } catch (e) { name = (e as Error).name; }
server.stop(true);
console.log(JSON.stringify({ name }));
`;
const STRICT_ONLY = "function f(x) { return x; }\nconsole.log(f(1));\n";

export function unavailable(): string | null {
  const missing: string[] = [];
  if (!BUN) missing.push("bun");
  if (!NODE) missing.push("node");
  if (!NPM) missing.push("npm");
  return missing.length > 0 ? `${missing.join(", ")} 이 PATH 에 없다` : null;
}

function sh(cmd: string[], cwd: string, timeout = 120_000) {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: "utf8", timeout });
  return {
    returncode: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

export function cleanupWorkdir(): void {
  if (tempWorkdir) {
    rmSync(tempWorkdir, { recursive: true, force: true });
    tempWorkdir = null;
    cachedWorkdir = null;
  }
}

export function workdir(): string {
  if (cachedWorkdir) return cachedWorkdir;
  const preset = process.env.YD_TS_WORKDIR;
  const d = preset ? preset : mkdtempSync(join(tmpdir(), "yd-ts-claims-"));
  if (!preset) {
    tempWorkdir = d;
    process.once("exit", cleanupWorkdir);
  }
  if (!existsSync(join(d, "node_modules", ".bin", "tsc"))) {
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, "package.json"),
      JSON.stringify({ name: "claims", private: true, type: "module", dependencies: PINNED }),
      "utf8",
    );
    const r = sh([NPM!, "install", "--no-audit", "--no-fund", "--loglevel=error"], d, 600_000);
    if (r.returncode !== 0) {
      throw new Error(`npm install 실패: ${r.stderr.slice(-500)}`);
    }
  }
  cachedWorkdir = d;
  return d;
}

function put(d: string, name: string, text: string): string {
  const p = join(d, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, "utf8");
  return p;
}

function tsc(d: string, args: string[], cwd: string = d): Obs {
  const r = sh([join(d, "node_modules", ".bin", "tsc"), "--noEmit", ...args], cwd);
  return { exit: r.returncode, out: (r.stdout + r.stderr).trim() };
}

function lastJson(r: { returncode: number; stdout: string; stderr: string }): Obs {
  if (r.returncode !== 0) {
    throw new Error(`시나리오 실패: ${(r.stderr || r.stdout).slice(-600)}`);
  }
  const lines = r.stdout.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]) as Obs;
}

const noTypecheck = (d: string): Obs => {
  const f = put(d, "bad.ts", BAD);
  const runRes = sh([BUN!, "run", f], d);
  const buildRes = sh([BUN!, "build", f, "--target", "browser"], d);
  return {
    runExit: runRes.returncode,
    runOut: runRes.stdout.trim(),
    buildExit: buildRes.returncode,
    buildBytes: buildRes.stdout.length,
  };
};

const tscCatches = (d: string): Obs => {
  put(d, "bad.ts", BAD);
  return tsc(d, ["--strict", "bad.ts"]);
};

const projectConfig = (d: string): Obs => {
  const sub = join(d, "proj");
  put(sub, "strict.ts", STRICT_ONLY);
  put(sub, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["strict.ts"] }));
  return { files: tsc(d, ["strict.ts"], sub), project: tsc(d, ["-p", "."], sub) };
};

const buildTarget = (d: string): Obs => {
  const f = put(d, "bad.ts", BAD);
  const def = sh([BUN!, "build", f], d).stdout;
  const browser = sh([BUN!, "build", f, "--target", "browser"], d).stdout;
  const bunOut = sh([BUN!, "build", f, "--target", "bun"], d).stdout;
  return {
    defaultIsBrowser: def === browser,
    bunHasPragma: bunOut.startsWith("// @bun"),
    browserHasPragma: browser.startsWith("// @bun"),
  };
};

const bunApi = (d: string): Obs => {
  const f = put(d, "bunapi.ts", BUNAPI);
  const bundle = join(d, "bundle.js");
  const buildRes = sh([BUN!, "build", f, "--target", "browser", "--outfile", bundle], d);
  const ran = sh([NODE!, bundle], d);
  return {
    buildExit: buildRes.returncode,
    nodeExit: ran.returncode,
    nodeErr: ran.stderr.includes("ReferenceError: Bun is not defined"),
  };
};

const cast = (d: string): Obs => {
  const f = put(d, "cast.ts", CAST);
  return { tsc: tsc(d, ["--strict", "cast.ts"]), runtime: sh([BUN!, "run", f], d).stdout.trim() };
};

const nonnull = (d: string): Obs => {
  const f = put(d, "nn.ts", NONNULL);
  const r = sh([BUN!, "run", f], d);
  return { tsc: tsc(d, ["--strict", "nn.ts"]), runExit: r.returncode, typeError: r.stderr.includes("TypeError") };
};

const exactOptional = (d: string): Obs => {
  const f = put(d, "eo.ts", EXACT);
  return {
    without: tsc(d, ["--strict", "eo.ts"]),
    with: tsc(d, ["--strict", "--exactOptionalPropertyTypes", "eo.ts"]),
    keyPresent: sh([BUN!, "run", f], d).stdout.trim(),
  };
};

const uncheckedIndex = (d: string): Obs => {
  put(d, "ix.ts", INDEX);
  return {
    without: tsc(d, ["--strict", "ix.ts"]),
    with: tsc(d, ["--strict", "--noUncheckedIndexedAccess", "ix.ts"]),
  };
};

const race = (d: string): Obs => lastJson(sh([BUN!, "run", put(d, "race.ts", RACE)], d));
const abort = (d: string): Obs => lastJson(sh([BUN!, "run", put(d, "abort.ts", ABORT)], d));
const emptyBody = (d: string): Obs => lastJson(sh([BUN!, "run", put(d, "empty.ts", EMPTY)], d));

export const EXPECT: Record<string, [(d: string) => Obs, (o: Obs) => boolean]> = {
  "BUN-NO-TYPECHECK": [
    noTypecheck,
    (o) => o.runExit === 0 && o.runOut === "string" && o.buildExit === 0 && o.buildBytes > 0,
  ],
  "TSC-CATCHES": [tscCatches, (o) => o.exit !== 0 && String(o.out).includes("TS2322")],
  "TSC-PROJECT-CONFIG": [
    projectConfig,
    (o) =>
      o.files.exit !== 0 &&
      String(o.files.out).includes("TS5112") &&
      o.project.exit !== 0 &&
      String(o.project.out).includes("TS7006"),
  ],
  "BUN-BUILD-TARGET": [
    buildTarget,
    (o) => Boolean(o.defaultIsBrowser) && Boolean(o.bunHasPragma) && !o.browserHasPragma,
  ],
  "BUN-API-IN-BROWSER": [
    bunApi,
    (o) => o.buildExit === 0 && o.nodeExit !== 0 && Boolean(o.nodeErr),
  ],
  "CAST-NOT-VALIDATION": [cast, (o) => o.tsc.exit === 0 && o.runtime === "string"],
  "NONNULL-NOT-VALIDATION": [nonnull, (o) => o.tsc.exit === 0 && o.runExit !== 0 && Boolean(o.typeError)],
  "EXACT-OPTIONAL": [
    exactOptional,
    (o) =>
      o.without.exit === 0 &&
      o.with.exit !== 0 &&
      String(o.with.out).includes("TS2375") &&
      o.keyPresent === "true",
  ],
  "UNCHECKED-INDEX": [
    uncheckedIndex,
    (o) =>
      o.without.exit === 0 &&
      o.with.exit !== 0 &&
      (String(o.with.out).includes("TS2532") || String(o.with.out).includes("TS18048")),
  ],
  "ASYNC-RACE": [race, (o) => o.naive === "r0"],
  "ASYNC-GUARD": [race, (o) => o.guarded === "r1"],
  "ABORT-CONTROLLER": [abort, (o) => o.name === "AbortError"],
  "EMPTY-BODY-200": [emptyBody, (o) => o.ok === true && o.parsed === "SyntaxError"],
};

export function run(claim: string): [Obs, boolean] {
  const [fn, ok] = EXPECT[claim];
  const obs = fn(workdir());
  return [obs, Boolean(ok(obs))];
}

export function versions(): string {
  const bunVer = BUN ? sh([BUN, "--version"], process.cwd()).stdout.trim() : "?";
  return `typescript ${PINNED.typescript} · bun ${bunVer}`;
}

export function main(): number {
  const why = unavailable();
  if (why) {
    console.log(`SKIP ${why}`);
    return 0;
  }
  let failed = 0;
  for (const claim of Object.keys(EXPECT)) {
    const [obs, ok] = run(claim);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${claim}: ${JSON.stringify(obs).slice(0, 300)}`);
  }
  console.log(`${Object.keys(EXPECT).length - failed}/${Object.keys(EXPECT).length} 단언 재현 (${versions()})`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
