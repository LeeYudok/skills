// check-agents-yaml.sh 회귀 테스트.
// 검증기는 PyYAML 이 필요하다. 없으면 skip 하고, CI 의 agents-yaml 잡은 PyYAML 을 깔고 실행한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKILL = resolve(import.meta.dir, "..");
const SCRIPT = join(SKILL, "scripts", "check-agents-yaml.sh");
const HAS_YAML = spawnSync("python3", ["-c", "import yaml"], { stdio: "ignore" }).status === 0;

const VALID = `schema_version: '1.0'
meta:
  name: fixture
  updated: '2026-10-04'
nodes:
- {id: app, type: script, label: 'App', path: scripts/app.sh}
- {id: db, type: postgres, label: 'DB'}
edges:
- {from: app, to: db, rel: uses_db, env: [DB_HOST]}
ports:
- {port: 8080, service: app, scope: local}
commands:
  local:
    run: ./scripts/app.sh
policies:
- {id: sync, rule: 'keep in sync', source: AGENTS.md}
`;

let repo = "";

function runCheck(text: string) {
  writeFileSync(join(repo, "AGENTS.yaml"), text, "utf8");
  return spawnSync("sh", [join(repo, "scripts", "check-agents-yaml.sh")], {
    encoding: "utf8",
  });
}

function assertFailsWith(text: string, needle: string): void {
  const r = runCheck(text);
  expect(r.status, r.stdout).toBe(1);
  expect(r.stdout).toContain(needle);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "agents-yaml-"));
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(repo, "scripts", "check-agents-yaml.sh"));
  writeFileSync(join(repo, "scripts", "app.sh"), "#!/bin/sh\n", "utf8");
  writeFileSync(join(repo, "AGENTS.md"), "# fixture\n", "utf8");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("CheckAgentsYaml", () => {
  test.skipIf(!HAS_YAML)("test_valid_passes", () => {
    const r = runCheck(VALID);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("[OK]");
  });

  test.skipIf(!HAS_YAML)("test_unquoted_date", () => {
    assertFailsWith(VALID.replace("'2026-10-04'", "2026-10-04"), "parsed as date");
  });

  test.skipIf(!HAS_YAML)("test_unquoted_version", () => {
    assertFailsWith(VALID.replace("schema_version: '1.0'", "schema_version: 1.10"), "expected string");
  });

  test.skipIf(!HAS_YAML)("test_edge_to_unknown_node", () => {
    assertFailsWith(VALID.replace("to: db", "to: cache"), "unknown node 'cache'");
  });

  test.skipIf(!HAS_YAML)("test_duplicate_node_id", () => {
    assertFailsWith(VALID.replace("{id: db,", "{id: app,"), "duplicate node id");
  });

  test.skipIf(!HAS_YAML)("test_missing_path", () => {
    assertFailsWith(VALID.replace("path: scripts/app.sh", "path: scripts/gone.sh"), "path not found 'scripts/gone.sh'");
  });

  test.skipIf(!HAS_YAML)("test_missing_command_file", () => {
    assertFailsWith(VALID.replace("run: ./scripts/app.sh", "run: ./scripts/gone.sh"), "path not found 'scripts/gone.sh'");
  });

  test.skipIf(!HAS_YAML)("test_port_must_be_int", () => {
    assertFailsWith(VALID.replace("port: 8080", "port: '8080'"), "port must be int");
  });

  test.skipIf(!HAS_YAML)("test_unknown_top_level_key", () => {
    assertFailsWith(VALID + "deliverables: []\n", "unknown top-level key 'deliverables'");
  });

  test.skipIf(!HAS_YAML)("test_x_prefixed_key_allowed", () => {
    const r = runCheck(VALID + "x-deliverables: []\n");
    expect(r.status, r.stdout).toBe(0);
  });

  test.skipIf(!HAS_YAML)("test_missing_required_key", () => {
    assertFailsWith(
      VALID.replace("edges:\n- {from: app, to: db, rel: uses_db, env: [DB_HOST]}\n", ""),
      "missing top-level key 'edges'",
    );
  });
});

describe("CopiedValidatorIsUnchanged", () => {
  const rootCopy = join(SKILL, "..", "..", "scripts", "check-agents-yaml.sh");
  test.skipIf(!existsSync(rootCopy))("test_root_copy_matches", () => {
    expect(readFileSync(rootCopy).equals(readFileSync(SCRIPT))).toBe(true);
  });
});
