// SKILL.md 의 엔진 공통 단언을 bun:sqlite 로 재현한다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as v from "../scripts/verify-db-claims.ts";

const SKILL = resolve(import.meta.dir, "..");

function check(claim: string): void {
  const [obs, ok] = v.run(claim);
  expect(ok, `${claim} 가 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
}

describe("DbClaims", () => {
  test("test_db_constraint_catches_bypassing_writer", () => check("CONSTRAINT-IN-DB"));
  test("test_null_equality_is_unknown", () => check("NULL-COMPARISON"));
  test("test_not_in_with_null_returns_nothing", () => check("NOT-IN-NULL"));
  test("test_unique_allows_many_nulls", () => check("UNIQUE-NULLS"));
  test("test_fk_does_not_create_index", () => check("FK-NOT-INDEXED"));
  test("test_function_on_column_skips_index", () => check("FUNCTION-ON-COLUMN"));
  test("test_n_plus_one_statement_count", () => check("N-PLUS-ONE"));
  test("test_offset_paging_duplicates_after_insert", () => check("OFFSET-DRIFT"));
  test("test_keyset_needs_unique_tiebreak", () => check("KEYSET-TIEBREAK"));
  test("test_transaction_is_all_or_nothing", () => check("TX-ATOMICITY"));
  test("test_string_concat_is_injectable", () => check("CONCAT-INJECTION"));
  test("test_placeholder_cannot_bind_identifier", () => check("PLACEHOLDER-NOT-IDENTIFIER"));
  test("test_soft_delete_needs_partial_unique", () => check("SOFT-DELETE-UNIQUE"));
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
