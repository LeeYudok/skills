#!/usr/bin/env bun
/**
 * SKILL.md 의 Go 단언을 설치된 Go 툴체인으로 재현한다 (이슈 #201).
 *
 *   bun .claude/skills/dok3-go/scripts/verify-go-claims.ts
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type Obs = Record<string, any>;

const GO = Bun.which("go");

export function goVersion(): [number, number] {
  if (!GO) return [0, 0];
  const r = spawnSync(GO, ["env", "GOVERSION"], { encoding: "utf8" });
  const m = /^go(\d+)\.(\d+)/.exec((r.stdout ?? "").trim());
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function goEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    GOTOOLCHAIN: "local",
    GOWORK: "off",
    GOFLAGS: "",
    GO111MODULE: "on",
  };
}

function makeMod(d: string, files: Record<string, string>, go = "1.22"): string {
  writeFileSync(join(d, "go.mod"), `module m\n\ngo ${go}\n`, "utf8");
  for (const [name, body] of Object.entries(files)) {
    const p = join(d, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, "utf8");
  }
  return d;
}

function runGo(d: string, ...args: string[]): { rc: number; out: string; err: string } {
  const r = spawnSync(GO!, args, { cwd: d, env: goEnv(), encoding: "utf8", timeout: 240_000 });
  return { rc: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

function runMain(d: string, src: string, gomod = "1.22", extra: Record<string, string> = {}) {
  makeMod(d, { "main.go": src, ...extra }, gomod);
  return runGo(d, "run", ".");
}

const LOOP_SRC = `package main

import "fmt"

func main() {
	var fs []func() int
	for i := 0; i < 3; i++ {
		fs = append(fs, func() int { return i })
	}
	for _, f := range fs {
		fmt.Print(f(), " ")
	}
}
`;

const checkTypedNil = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import "fmt"

type MyErr struct{}

func (*MyErr) Error() string { return "x" }

func typed() error  { var e *MyErr; return e }
func literal() error { return nil }

func main() { fmt.Println(typed() != nil, literal() != nil) }
`,
  );
  const parts = r.out ? r.out.split(/\s+/) : [];
  return {
    typed_nil_is_non_nil: parts[0] ?? r.err,
    literal_nil_is_non_nil: parts[1] ?? r.err,
  };
};

const checkWrapChain = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
)

var ErrNotFound = errors.New("not found")

func main() {
	_, base := os.Open("/nonexistent/x")
	w := fmt.Errorf("열기 실패: %w", ErrNotFound)
	v := fmt.Errorf("열기 실패: %v", ErrNotFound)
	var pe *fs.PathError
	wp := fmt.Errorf("열기 실패: %w", base)
	vp := fmt.Errorf("열기 실패: %v", base)
	fmt.Println(errors.Is(w, ErrNotFound), errors.Is(v, ErrNotFound),
		errors.As(wp, &pe), errors.As(vp, &pe))
}
`,
  );
  const f = r.out ? r.out.split(/\s+/) : [];
  return { raw: r.out || r.err, is_w: f[0] ?? "", is_v: f[1] ?? "", as_w: f[2] ?? "", as_v: f[3] ?? "" };
};

const checkLoopvar = (d: string): Obs => {
  const newDir = join(d, "new");
  const oldDir = join(d, "old");
  mkdirSync(newDir);
  mkdirSync(oldDir);
  return { go_1_22: runMain(newDir, LOOP_SRC, "1.22").out, go_1_21: runMain(oldDir, LOOP_SRC, "1.21").out };
};

const checkServeMux = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
)

func hit(mux *http.ServeMux, method, path string) string {
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return fmt.Sprintf("%d:%s", rec.Code, rec.Body.String())
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/rooms/{ref}", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, r.PathValue("ref"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "fallback") })
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "api") })
	fmt.Println(hit(mux, "GET", "/api/rooms/abc"))
	fmt.Println(hit(mux, "GET", "/api/other"))
	fmt.Println(hit(mux, "GET", "/zzz"))
	fmt.Println(hit(mux, "GET", "/api/rooms/a%20b"))
	fmt.Println(hit(mux, "GET", "/api/rooms/a%2Fb"))
	only := http.NewServeMux()
	only.HandleFunc("GET /api/rooms/{ref}", func(w http.ResponseWriter, r *http.Request) {})
	fmt.Println(hit(only, "POST", "/api/rooms/abc"))
}
`,
  );
  return { raw: r.out || r.err, lines: r.out ? r.out.split(/\r?\n/) : [] };
};

const checkEmbed = (d: string): Obs => {
  const out: Obs = {};
  for (const [tag, pat] of [
    ["plain", "dist"],
    ["all", "all:dist"],
  ] as const) {
    const sub = join(d, tag);
    mkdirSync(sub);
    makeMod(sub, {
      "main.go": `package main

import (
	"embed"
	"fmt"
	"io/fs"
)

//go:embed ${pat}
var f embed.FS

func main() {
	var names []string
	fs.WalkDir(f, ".", func(p string, e fs.DirEntry, err error) error {
		if !e.IsDir() { names = append(names, p) }
		return nil
	})
	fmt.Println(names)
}
`,
      "dist/index.html": "x",
      "dist/.hidden": "x",
      "dist/_skip.txt": "x",
    });
    out[tag] = runGo(sub, "run", ".").out;
  }
  return out;
};

const checkEmbedMissing = (d: string): Obs => {
  makeMod(d, {
    "main.go": `package main

import "embed"

//go:embed dist
var f embed.FS

func main() { _ = f }
`,
  });
  const r = runGo(d, "build", "./...");
  return { rc: r.rc, err: r.err };
};

const checkEmbedParent = (d: string): Obs => {
  const xDir = join(d, "x");
  const upDir = join(d, "up");
  const pkgDir = join(xDir, "pkg");
  mkdirSync(xDir);
  mkdirSync(upDir);
  mkdirSync(pkgDir, { recursive: true });
  makeMod(xDir, {});
  writeFileSync(join(upDir, "a.txt"), "x", "utf8");
  writeFileSync(
    join(pkgDir, "main.go"),
    `package main

import "embed"

//go:embed ../../up/a.txt
var f embed.FS

func main() { _ = f }
`,
    "utf8",
  );
  const r = runGo(xDir, "build", "./...");
  return { rc: r.rc, err: r.err };
};

const checkDeferInLoop = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import "fmt"

func main() {
	for i := 0; i < 3; i++ {
		defer fmt.Println("defer", i)
		fmt.Println("body", i)
	}
	fmt.Println("loop end")
}
`,
  );
  return { order: r.out ? r.out.split(/\r?\n/) : [] };
};

const checkAppendAlias = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import (
	"fmt"
	"slices"
)

func main() {
	a := make([]int, 3, 10)
	b := append(a, 1)
	b[0] = 99
	c := append(slices.Clone(a), 1)
	c[1] = 77
	fmt.Println(a[0], a[1])
}
`,
  );
  return { a: r.out || r.err };
};

const checkJsonNilSlice = (d: string): Obs => {
  const r = runMain(
    d,
    `package main

import (
	"encoding/json"
	"fmt"
)

func main() {
	var n []int
	e := []int{}
	a, _ := json.Marshal(n)
	b, _ := json.Marshal(e)
	fmt.Println(string(a), string(b))
}
`,
  );
  return { out: r.out || r.err };
};

const checkOsRoot = (d: string): Obs => {
  makeMod(
    d,
    {
      "main.go": `package main

import (
	"fmt"
	"os"
)

func main() {
	root, err := os.OpenRoot("jail")
	if err != nil { panic(err) }
	defer root.Close()
	for _, p := range []string{"in.txt", "../secret.txt", "link/secret.txt"} {
		f, err := root.Open(p)
		if f != nil { f.Close() }
		fmt.Println(p, err == nil)
	}
}
`,
      "jail/in.txt": "ok",
    },
    "1.24",
  );
  writeFileSync(join(d, "secret.txt"), "s", "utf8");
  symlinkSync(d, join(d, "jail", "link"));
  const r = runGo(d, "run", ".");
  return { lines: r.out ? r.out.split(/\r?\n/) : [], err: r.err };
};

const checkEvalSymlinks = (d: string): Obs => {
  mkdirSync(join(d, "jail"));
  mkdirSync(join(d, "secret"));
  symlinkSync(join(d, "secret"), join(d, "jail", "link"));
  const progDir = join(d, "prog");
  mkdirSync(progDir);
  makeMod(progDir, {
    "main.go": `package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	jail, _ := filepath.EvalSymlinks(os.Args[1])
	p := filepath.Join(os.Args[1], "link", "x")
	lexical := strings.HasPrefix(filepath.Clean(p), os.Args[1])
	real, _ := filepath.EvalSymlinks(filepath.Dir(p))
	resolved := strings.HasPrefix(real, jail+string(filepath.Separator))
	fmt.Println(lexical, resolved)
}
`,
  });
  const binPath = join(progDir, "p");
  const b = runGo(progDir, "build", "-o", binPath, ".");
  const o = spawnSync(binPath, [join(d, "jail")], { encoding: "utf8" });
  return { build_rc: b.rc, out: (o.stdout ?? "").trim() };
};

const checkStdversionVet = (d: string): Obs => {
  const src = `package main

import "errors"

func main() { _, _ = errors.AsType[*MyErr](errors.New("x")) }

type MyErr struct{}

func (*MyErr) Error() string { return "x" }
`;
  const oldDir = join(d, "old");
  const newDir = join(d, "new");
  mkdirSync(oldDir);
  mkdirSync(newDir);
  makeMod(oldDir, { "main.go": src }, "1.24");
  makeMod(newDir, { "main.go": src }, "1.26");
  return { vet_1_24: runGo(oldDir, "vet", "./..."), vet_1_26: runGo(newDir, "vet", "./...") };
};

const checkWaitgroupGo = (d: string): Obs => {
  const src = `package main

import "sync"

func main() {
	var wg sync.WaitGroup
	wg.Go(func() {})
	wg.Wait()
}
`;
  const oldDir = join(d, "old");
  const newDir = join(d, "new");
  mkdirSync(oldDir);
  mkdirSync(newDir);
  makeMod(oldDir, { "main.go": src }, "1.24");
  makeMod(newDir, { "main.go": src }, "1.25");
  return { vet_1_24: runGo(oldDir, "vet", "./..."), run_1_25: runGo(newDir, "run", ".") };
};

export const EXPECT: Record<string, [(d: string) => Obs, (o: Obs) => boolean]> = {
  "TYPED-NIL": [checkTypedNil, (o) => o.typed_nil_is_non_nil === "true" && o.literal_nil_is_non_nil === "false"],
  "ERRORS-WRAP-W": [checkWrapChain, (o) => o.is_w === "true" && o.as_w === "true"],
  "ERRORS-WRAP-V": [checkWrapChain, (o) => o.is_v === "false" && o.as_v === "false"],
  "LOOPVAR-122": [checkLoopvar, (o) => String(o.go_1_22).trim().split(/\s+/).join(",") === "0,1,2"],
  "LOOPVAR-OLD": [checkLoopvar, (o) => String(o.go_1_21).trim().split(/\s+/).join(",") === "3,3,3"],
  "MUX-METHOD-WILDCARD": [checkServeMux, (o) => o.lines[0] === "200:abc" && String(o.lines[5]).startsWith("405:")],
  "MUX-SPECIFIC-WINS": [checkServeMux, (o) => o.lines[1] === "200:api" && o.lines[2] === "200:fallback"],
  "MUX-PATHVALUE-DECODED": [checkServeMux, (o) => o.lines[3] === "200:a b" && o.lines[4] === "200:a/b"],
  "EMBED-NO-MATCH": [checkEmbedMissing, (o) => o.rc !== 0 && String(o.err).includes("no matching files found")],
  "EMBED-PARENT": [checkEmbedParent, (o) => o.rc !== 0 && String(o.err).includes("../")],
  "EMBED-HIDDEN": [
    checkEmbed,
    (o) =>
      !String(o.plain).includes(".hidden") &&
      !String(o.plain).includes("_skip.txt") &&
      String(o.all).includes(".hidden") &&
      String(o.all).includes("_skip.txt"),
  ],
  "DEFER-IN-LOOP": [
    checkDeferInLoop,
    (o) =>
      JSON.stringify(o.order.slice(0, 4)) === JSON.stringify(["body 0", "body 1", "body 2", "loop end"]) &&
      JSON.stringify(o.order.slice(4)) === JSON.stringify(["defer 2", "defer 1", "defer 0"]),
  ],
  "APPEND-ALIAS": [checkAppendAlias, (o) => o.a === "99 0"],
  "JSON-NIL-SLICE": [checkJsonNilSlice, (o) => o.out === "null []"],
  "OS-ROOT": [
    checkOsRoot,
    (o) => JSON.stringify(o.lines) === JSON.stringify(["in.txt true", "../secret.txt false", "link/secret.txt false"]),
  ],
  "SYMLINK-BYPASS": [checkEvalSymlinks, (o) => o.out === "true false"],
  "VET-STDVERSION-ASTYPE": [
    checkStdversionVet,
    (o) => o.vet_1_24.rc !== 0 && String(o.vet_1_24.err).includes("go1.26") && o.vet_1_26.rc === 0,
  ],
  "WG-GO": [checkWaitgroupGo, (o) => o.run_1_25.rc === 0 && o.vet_1_24.rc !== 0],
};

const MIN_GO: Record<string, [number, number]> = {
  "OS-ROOT": [1, 24],
  "VET-STDVERSION-ASTYPE": [1, 26],
  "WG-GO": [1, 25],
  "LOOPVAR-122": [1, 22],
  "LOOPVAR-OLD": [1, 22],
  "MUX-METHOD-WILDCARD": [1, 22],
  "MUX-SPECIFIC-WINS": [1, 22],
  "MUX-PATHVALUE-DECODED": [1, 22],
};

export function skipReason(claim: string): string | null {
  if (!GO) return "go 가 PATH 에 없다";
  const need = MIN_GO[claim];
  if (!need) return null;
  const [maj, min] = goVersion();
  if (maj < need[0] || (maj === need[0] && min < need[1])) {
    return `go${need[0]}.${need[1]}+ 필요, 설치본은 go${maj}.${min}`;
  }
  return null;
}

export function run(claim: string): [Obs, boolean] {
  const [fn, ok] = EXPECT[claim];
  const tmp = mkdtempSync(join(tmpdir(), "yd-go-"));
  try {
    const obs = fn(tmp);
    return [obs, Boolean(ok(obs))];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function main(): number {
  if (!GO) {
    console.log("SKIP go 가 PATH 에 없어 Go 단언을 재현하지 못했다");
    return 0;
  }
  console.log((spawnSync(GO, ["version"], { encoding: "utf8" }).stdout ?? "").trim());
  let failed = 0;
  let skipped = 0;
  for (const claim of Object.keys(EXPECT)) {
    const why = skipReason(claim);
    if (why) {
      skipped++;
      console.log(`skip ${claim}: ${why}`);
      continue;
    }
    const [obs, ok] = run(claim);
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${claim}: ${JSON.stringify(obs)}`);
  }
  console.log(`${Object.keys(EXPECT).length - failed - skipped}/${Object.keys(EXPECT).length} 단언 재현 (건너뜀 ${skipped})`);
  return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exit(main());
}
