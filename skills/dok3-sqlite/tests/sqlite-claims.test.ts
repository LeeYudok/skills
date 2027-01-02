// SKILL.md 단언을 실제 SQLite (bun:sqlite) 로 재현한다 (이슈 #201).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as v from "../scripts/verify-sqlite-claims.ts";

const SKILL = resolve(import.meta.dir, "..");

function check(claim: string): void {
  const [obs, ok] = v.run(claim);
  expect(ok, `${claim} 가 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
}

describe("SqliteClaims", () => {
  test("test_ro_rejects_write", () => check("RO-WRITE-REJECTED"));
  test("test_ro_leaves_original", () => check("RO-ORIGINAL-UNCHANGED"));
  test("test_ro_wal_is_not_clean", () => check("RO-WAL-NOT-CLEAN"));
  test("test_immutable_reads_without_sidecars", () => check("IMMUTABLE-NO-SIDECAR"));
  test("test_rw_open_of_wal_creates_sidecars", () => check("RW-WAL-SIDECARS"));
  test("test_unencoded_question_mark_opens_other_file", () => check("URI-QUESTION-MARK"));
  test("test_main_file_copy_loses_wal_commits", () => check("WAL-COPY-LOSES-DATA"));
  test("test_foreign_keys_are_per_connection", () => check("FK-PER-CONNECTION"));
  test("test_like_wildcards_need_escape", () => check("LIKE-ESCAPE"));
  test("test_like_ignores_case_for_ascii_only", () => check("LIKE-ASCII-CASE"));
  test("test_composite_index_needs_leading_column", () => check("INDEX-PREFIX"));
  test("test_busy_timeout_waits_for_lock", () => check("BUSY-TIMEOUT"));
  test("test_transaction_batches_inserts", () => check("TX-BATCH"));
  test("test_user_version_persists", () => check("USER-VERSION"));
});

describe("ClaimsList", () => {
  test("test_every_reproduction_is_listed", () => {
    const claims = (JSON.parse(readFileSync(join(SKILL, "tests", "claims.json"), "utf8")) as { claims: Array<{ id: string }> }).claims;
    expect(claims.map((c) => c.id).sort()).toEqual(Object.keys(v.EXPECT).sort());
  });

  test("test_script_exits_zero", () => {
    expect(v.main(true)).toBe(0);
  });
});
