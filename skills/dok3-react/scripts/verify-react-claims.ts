#!/usr/bin/env bun
/**
 * SKILL.md 의 React 단언을 react@19 로 재현한다 (이슈 #201).
 *
 *   bun .claude/skills/dok3-react/scripts/verify-react-claims.ts
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type Obs = Record<string, any>;

const HERE = resolve(import.meta.dir);
export const PINNED = {
  react: "19.3.0",
  "react-dom": "19.3.0",
  jsdom: "30.1.2",
  eslint: "10.12.0",
  "eslint-plugin-react-hooks": "7.1.1",
};

const NODE = Bun.which("node");
const NPM = Bun.which("npm");
let cachedWorkdir: string | null = null;
let tempWorkdir: string | null = null;

export function unavailable(): string | null {
  if (!NODE || !NPM) return "node 또는 npm 이 PATH 에 없다";
  return null;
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
  const preset = process.env.YD_REACT_WORKDIR;
  const d = preset ? preset : mkdtempSync(join(tmpdir(), "yd-react-claims-"));
  if (!preset) {
    tempWorkdir = d;
    process.once("exit", cleanupWorkdir);
  }
  if (!existsSync(join(d, "node_modules", "react"))) {
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, "package.json"),
      JSON.stringify({ name: "claims", private: true, type: "module", dependencies: PINNED }),
      "utf8",
    );
    const r = spawnSync(NPM!, ["install", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: d,
      encoding: "utf8",
      timeout: 600_000,
    });
    if (r.status !== 0) {
      throw new Error(`npm install 실패: ${(r.stderr ?? "").slice(-500)}`);
    }
  }
  copyFileSync(join(HERE, "react_claims.mjs"), join(d, "react_claims.mjs"));
  cachedWorkdir = d;
  return d;
}

export function scenario(name: string, nodeEnv = "development"): Obs {
  const d = workdir();
  const r = spawnSync(NODE!, ["react_claims.mjs", name], {
    cwd: d,
    env: { ...process.env, NODE_ENV: nodeEnv },
    encoding: "utf8",
    timeout: 120_000,
  });
  if (r.status !== 0) {
    throw new Error(`시나리오 ${name} 실패: ${(r.stderr ?? "").slice(-800)}`);
  }
  const lines = (r.stdout ?? "").trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]) as Obs;
}

export const EXPECT: Record<string, [string, (o: Obs) => boolean]> = {
  "DERIVED-IN-RENDER": [
    "derived",
    (o) =>
      o.ssr?.effect === "<p>0</p>" &&
      o.ssr?.calc === "<p>2</p>" &&
      o.renders?.effect === 2 &&
      o.renders?.calc === 1 &&
      o.effectText === "2" &&
      o.calcText === "2",
  ],
  "STRICT-EFFECT-TWICE": [
    "strictmode",
    (o) =>
      o.env === "development" &&
      JSON.stringify(o.strict) === JSON.stringify(["mount", "cleanup", "mount"]) &&
      JSON.stringify(o.plain) === JSON.stringify(["mount"]),
  ],
  "STRICT-DEV-ONLY": [
    "strictmode:production",
    (o) => o.env === "production" && JSON.stringify(o.strict) === JSON.stringify(["mount"]),
  ],
  "ASYNC-RACE": ["race", (o) => o.naive === "A-msgs" && o.guarded === "B2-msgs"],
  "INDEX-KEY": [
    "indexkey",
    (o) =>
      o.index?.id === "b" &&
      o.index?.value === "typed-into-a" &&
      o.id?.id === "b" &&
      o.id?.value === "",
  ],
  "KEY-RESET": [
    "keyreset",
    (o) => o.afterClick === "1" && o.sameKey === "1" && o.newKey === "0",
  ],
  "INLINE-COMPONENT": [
    "inlinecomponent",
    (o) => o.inline?.sameNode === false && o.inline?.attached === false && o.hoisted?.sameNode === true,
  ],
  "REF-AS-PROP": ["refprop", (o) => o.refIsInput === true],
  "REF-CLEANUP": [
    "refprop",
    (o) => JSON.stringify(o.log) === JSON.stringify(["attach:DIV", "cleanup"]),
  ],
  "USE-CONDITIONAL": [
    "use",
    (o) =>
      String(o.ctxOn).includes("provided") &&
      String(o.ctxOff).includes("off") &&
      String(o.promise).includes("resolved"),
  ],
  "USE-ACTION-STATE-SPA": [
    "actionstate",
    (o) => o.before === "init" && o.after === "saved:x",
  ],
  "TEXT-ESCAPED": [
    "escape",
    (o) => String(o.text).includes("&lt;img") && !String(o.text).includes("<img"),
  ],
  "INNERHTML-RAW": ["escape", (o) => String(o.raw).includes("<img src=x onerror=alert(1)>")],
  "JS-URL": ["jsurl", (o) => !String(o.html).includes("javascript:alert(1)")],
  "LINT-MISSING-DEP": [
    "eslint",
    (o) =>
      Array.isArray(o.missingDep) &&
      o.missingDep.some(
        (m: { rule?: string; msg?: string }) =>
          m.rule === "react-hooks/exhaustive-deps" && String(m.msg).includes("missing dependency"),
      ) &&
      Array.isArray(o.clean) &&
      o.clean.length === 0,
  ],
  "LINT-HOOK-CONDITIONAL": [
    "eslint",
    (o) =>
      Array.isArray(o.conditionalHook) &&
      o.conditionalHook.some(
        (m: { rule?: string; severity?: number }) =>
          m.rule === "react-hooks/rules-of-hooks" && m.severity === 2,
      ),
  ],
  WATERFALL: ["waterfall", (o) => o.sequential >= 230 && o.parallel < 200],
  "DEFERRED-VALUE": [
    "deferred",
    (o) => JSON.stringify(o.log) === JSON.stringify(["b/a", "b/b"]) && o.text === "b",
  ],
  "MEMO-FRESH-OBJECT": ["memo", (o) => o.freshObject === 1 && o.stableObject === 0],
};

export function run(claim: string): [Obs, boolean] {
  const [spec, ok] = EXPECT[claim];
  const sep = spec.indexOf(":");
  const name = sep >= 0 ? spec.slice(0, sep) : spec;
  const nodeEnv = sep >= 0 ? spec.slice(sep + 1) : "development";
  const obs = scenario(name, nodeEnv || "development");
  return [obs, Boolean(ok(obs))];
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
  console.log(`${Object.keys(EXPECT).length - failed}/${Object.keys(EXPECT).length} 단언 재현 (react ${PINNED.react})`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
