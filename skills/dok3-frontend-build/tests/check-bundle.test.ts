// check-bundle.ts 회귀 테스트.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import * as checkBundle from "../scripts/check-bundle.ts";

let dir = "";

function write(name: string, text: string): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
  return path;
}

function kinds(allowed: string[] = []): string[] {
  const [found] = checkBundle.collect(dir, new Set(allowed));
  return found.map((f) => f.kind);
}

function incompressible(n: number): string {
  let state = 0x2545f491;
  const chars: string[] = [];
  for (let i = 0; i < n; i++) {
    state = Number((BigInt(state) * 1103515245n + 12345n) & 0x7fffffffn);
    chars.push(String.fromCharCode(0x20 + ((state >> 13) % 95)));
  }
  return chars.join("");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "check-bundle-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("TestExternalURL", () => {
  test("test_external_url_is_reported_with_line", () => {
    write("index.html", "<html>\n<link href='https://fonts.example.com/x.css'>\n</html>");
    const [found] = checkBundle.collect(dir, new Set());
    expect(found.length).toBe(1);
    expect(found[0].kind).toBe("external-url");
    expect(found[0].line).toBe(2);
  });

  test("test_localhost_and_private_ranges_are_not_external", () => {
    write(
      "assets/app.js",
      [
        "fetch('http://localhost:9992/api')",
        "fetch('http://127.0.0.1/x')",
        "fetch('http://10.0.0.0/y')",
      ].join("\n"),
    );
    expect(kinds()).toEqual([]);
  });

  test("test_xml_namespace_is_not_a_request", () => {
    write("assets/icon.js", "const NS='http://www.w3.org/2000/svg'");
    expect(kinds()).toEqual([]);
  });

  test("test_allow_host_exempts", () => {
    write("assets/app.js", "fetch('https://ui.doksam.com/r/x.json')");
    expect(kinds()).toEqual(["external-url"]);
    expect(kinds(["ui.doksam.com"])).toEqual([]);
  });

  test("test_doc_link_in_error_message_is_not_flagged", () => {
    write("assets/app.js", 'throw Error("자세히: https://react.dev/errors/418")');
    write("assets/app.css", "/* https://tailwindcss.com/docs */\n.a{color:red}");
    expect(kinds()).toEqual([]);
  });

  test("test_strict_mode_reports_doc_links", () => {
    write("assets/app.js", 'throw Error("https://react.dev/errors/418")');
    const [found] = checkBundle.collect(dir, new Set(), true);
    expect(found.map((f) => f.kind)).toEqual(["external-url"]);
  });

  test("test_requesting_contexts_are_flagged", () => {
    const cases: Record<string, string> = {
      "a.html": '<script src="https://cdn.example.com/x.js"></script>',
      "b.css": "@import 'https://fonts.example.com/x.css';",
      "c.css": ".a{background:url(https://img.example.com/x.png)}",
      "d.js": 'fetch("https://api.example.com/x")',
      "e.js": 'el.src = "https://cdn.example.com/y.js"',
    };
    for (const [name, body] of Object.entries(cases)) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      write(name, body);
      expect(kinds(), `${name} 이 안 잡혔다`).toEqual(["external-url"]);
    }
  });

  test("test_binary_assets_are_not_scanned", () => {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "font.woff2"), Buffer.from("\x00https://evil.example.com\x00"));
    expect(kinds()).toEqual([]);
  });
});

describe("TestSourcemap", () => {
  test("test_map_file_is_reported", () => {
    write("assets/app.js.map", "{}");
    expect(kinds()).toEqual(["sourcemap"]);
  });

  test("test_source_mapping_comment_is_reported", () => {
    write("assets/app.js", "console.log(1)\n//# sourceMappingURL=app.js.map");
    expect(kinds()).toEqual(["sourcemap"]);
  });
});

describe("TestBudget", () => {
  test("test_fixture_is_actually_incompressible", () => {
    const body = Buffer.from(incompressible(200_000));
    expect(gzipSync(body, { level: 6 }).byteLength).toBeGreaterThan(body.byteLength * 0.5);
  });

  test("test_small_bundle_passes", () => {
    write("assets/app.js", "const a=1");
    write("assets/app.css", ".a{color:red}");
    expect(kinds()).toEqual([]);
  });

  test("test_oversized_js_is_reported", () => {
    write("assets/app.js", incompressible(checkBundle.BUDGET_JS * 3));
    const [found, totals] = checkBundle.collect(dir, new Set());
    expect(found.map((f) => f.kind)).toContain("budget");
    expect(totals.js).toBeGreaterThan(checkBundle.BUDGET_JS);
  });

  test("test_gzip_size_is_measured_not_raw", () => {
    write("assets/app.js", "a".repeat(checkBundle.BUDGET_JS * 4));
    const [found, totals] = checkBundle.collect(dir, new Set());
    expect(found.map((f) => f.kind)).toEqual([]);
    expect(totals.js).toBeLessThan(checkBundle.BUDGET_JS);
  });
});

describe("TestGzipHelper", () => {
  test("test_gzip_size_matches_gzip_module", () => {
    const path = write("assets/app.js", "const answer = 42");
    expect(checkBundle.gzipSize(path)).toBe(gzipSync(readFileSync(path), { level: 6 }).byteLength);
  });
});
