// 공개 전 검사 범위와 출력의 값 가림을 임시 Git 저장소에서 검증한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCAN = resolve(import.meta.dir, "..", "scripts", "scan.ts");
const SYNTHETIC_VALUE = "gh" + "p_" + "SyntheticGateValue".repeat(2);
const HOME_PATH = "/Users/" + "fictional-account/private";
const HOST = "fake-build-box." + "localdomain";

let repo: string;
let env: Record<string, string | undefined>;

function git(...args: string[]): string {
  const res = Bun.spawnSync(["git", ...args], {
    cwd: repo,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
  return res.stdout.toString().trim();
}

function scan(expected: number, ...args: string[]): string {
  const res = Bun.spawnSync(["bun", SCAN, ...args], {
    cwd: repo,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = res.stdout.toString() + res.stderr.toString();
  expect(res.exitCode, output).toBe(expected);
  return output;
}

describe("PrivacyGate", () => {
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "privacy-gate-"));
    env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    git("init", "-q");
    git("config", "user.name", "Privacy fixture");
    git("config", "user.email", "fixture@example.test");
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("test_default_allowance", () => {
    writeFileSync(
      join(repo, "example.txt"),
      "fixture@example.test localhost.localdomain 127.0.0.1\n",
      "utf8",
    );
    git("add", "example.txt");
    scan(0, "--staged");
    git("commit", "-qm", "Fixture <fixture@localhost.localdomain>");
    scan(0, "--history");
  });

  test("test_go_xml_name_is_not_a_host", () => {
    const target = join(repo, "render.go");
    writeFileSync(
      target,
      'switch t.Name.Local {\nif a.Name.Local == "id" {\n',
      "utf8",
    );
    scan(0, "--files", "render.go");
    for (const host of ["build.name." + "local", "Build-Box." + "Local"]) {
      writeFileSync(target, host + "\n", "utf8");
      expect(scan(1, "--files", "render.go")).toContain("내부 호스트");
    }
  });

  test("test_staged_contents_and_redaction", () => {
    const name = SYNTHETIC_VALUE + ".txt";
    const target = join(repo, name);
    writeFileSync(target, [SYNTHETIC_VALUE, HOME_PATH, HOST].join("\n"), "utf8");
    git("add", "--", name);
    writeFileSync(target, "clean working copy\n", "utf8");
    const output = scan(1, "--staged");
    for (const location of ["서비스 토큰", "개인 홈 경로", "내부 호스트", "파일명", "[가림]"]) {
      expect(output).toContain(location);
    }
    for (const value of [SYNTHETIC_VALUE, HOME_PATH, HOST]) {
      expect(output).not.toContain(value);
    }
  });

  test("test_removed_secret_in_new_commits", () => {
    git("commit", "-qm", "Base", "--allow-empty");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "fixture.txt"), SYNTHETIC_VALUE, "utf8");
    git("add", "fixture.txt");
    git("commit", "-qm", "Add fixture");
    git("rm", "fixture.txt");
    git("commit", "-qm", "Remove fixture");
    scan(0, "--worktree");
    expect(scan(1, "--range", `${base}..HEAD`)).toContain("서비스 토큰");
    expect(scan(1, "--history")).toContain("서비스 토큰");
  });

  test("test_file_modes_and_incomplete_scan", () => {
    const utf16 = Buffer.from(SYNTHETIC_VALUE, "utf16le");
    writeFileSync(
      join(repo, "fixture.txt"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]),
    );
    expect(scan(1, "--files", "fixture.txt")).toContain("서비스 토큰");
    writeFileSync(join(repo, "fixture.bin"), Buffer.from([0x00, 0xff]));
    expect(scan(2, "--files", "fixture.bin")).toContain("미검사");
    expect(scan(2, "--files", "missing.txt")).toContain("파일 읽기 실패");
  });
});
