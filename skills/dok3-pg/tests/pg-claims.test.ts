// SKILL.md 단언을 일회용 실제 PostgreSQL 로 재현한다.
// YD_PG_PSQL 이 없으면 서버가 필요한 테스트는 skip 한다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as v from "../scripts/verify-pg-claims.ts";

const SKILL = resolve(import.meta.dir, "..");
const hasServer = Boolean((process.env[v.ENV] ?? "").trim());

function claimTest(name: string, claim: string): void {
  test.skipIf(!hasServer)(
    name,
    async () => {
      const [obs, ok] = await v.run(claim);
      expect(ok, `${claim} 가 postgres ${v.serverVersion()} 에서 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
    },
    60_000,
  );
}

describe("PgClaims", () => {
  claimTest("test_fk_column_is_not_indexed", "FK-NOT-INDEXED");
  claimTest("test_small_table_seq_scan_is_expected", "SEQSCAN-SMALL-TABLE");
  claimTest("test_lower_needs_expression_index", "LOWER-EXPRESSION-INDEX");
  claimTest("test_like_prefix_needs_pattern_ops", "LIKE-PATTERN-OPS");
  claimTest("test_partial_index_needs_implied_predicate", "PARTIAL-INDEX");
  claimTest("test_timestamp_drops_offset", "TIMESTAMP-DROPS-OFFSET");
  claimTest("test_float_is_not_money", "FLOAT-MONEY");
  claimTest("test_add_column_does_not_rewrite", "ADD-COLUMN-NO-REWRITE");
  claimTest("test_volatile_default_rewrites", "VOLATILE-DEFAULT-REWRITES");
  claimTest("test_int_to_bigint_rewrites", "ALTER-TYPE-REWRITES");
  claimTest("test_varchar_widen_does_not_rewrite", "VARCHAR-WIDEN-NO-REWRITE");
  claimTest("test_set_not_null_scans_without_rewrite", "SET-NOT-NULL-SCAN");
  claimTest("test_not_valid_constraint_checks_new_rows_only", "NOT-VALID-CONSTRAINT");
  claimTest("test_create_index_concurrently_fails_in_transaction", "CIC-IN-TRANSACTION");
  claimTest("test_create_index_blocks_writes", "CREATE-INDEX-BLOCKS-WRITES");
  claimTest("test_explain_analyze_executes_statement", "EXPLAIN-ANALYZE-EXECUTES");
  claimTest("test_serializable_raises_40001", "SERIALIZATION-RETRY");
  claimTest("test_read_committed_allows_write_skew", "READ-COMMITTED-WRITE-SKEW");
  claimTest("test_open_transaction_blocks_vacuum", "LONG-TX-BLOCKS-VACUUM");
  claimTest("test_idle_read_committed_does_not_block_vacuum", "IDLE-RC-NO-VACUUM-BLOCK");
  claimTest("test_queued_alter_blocks_readers", "LOCK-QUEUE");
  claimTest("test_unique_allows_many_nulls", "UNIQUE-NULLS");
  test.skipIf(!hasServer)(
    "test_script_exits_zero",
    async () => {
      expect(await v.main(true)).toBe(0);
    },
    120_000,
  );
});

describe("ClaimsList", () => {
  test("test_every_reproduction_is_listed", () => {
    const claims = (JSON.parse(readFileSync(join(SKILL, "tests", "claims.json"), "utf8")) as { claims: Array<{ id: string }> }).claims;
    expect(claims.map((c) => c.id).sort()).toEqual(Object.keys(v.EXPECT).sort());
  });

  test("test_missing_env_is_reported", () => {
    const saved = process.env[v.ENV];
    delete process.env[v.ENV];
    try {
      expect(() => v.command()).toThrow(v.ENV);
    } finally {
      if (saved !== undefined) process.env[v.ENV] = saved;
    }
  });
});
