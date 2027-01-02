// SKILL.md 단언을 실제 Oracle 로 재현한다.
// YD_ORACLE_SQLPLUS 가 없으면 Oracle 이 필요한 테스트는 skip 한다.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as v from "../scripts/verify-oracle-claims.ts";

const SKILL = resolve(import.meta.dir, "..");
const hasOracle = Boolean((process.env[v.ENV] ?? "").trim());

function claimTest(name: string, claim: string): void {
  test.skipIf(!hasOracle)(
    name,
    () => {
      const [obs, ok] = v.check(claim);
      expect(ok, `${claim} 가 Oracle 에서 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
    },
    60_000,
  );
}

describe("OracleClaims", () => {
  claimTest("test_empty_string_is_null", "EMPTY-STRING-NULL");
  claimTest("test_concat_with_null_keeps_string", "CONCAT-NULL");
  claimTest("test_date_equality_misses_time", "DATE-HAS-TIME");
  claimTest("test_to_date_depends_on_session_format", "NLS-DATE-FORMAT");
  claimTest("test_varchar2_counts_bytes", "VARCHAR2-BYTES");
  claimTest("test_varchar2_4000_byte_cap", "VARCHAR2-4000-CAP");
  claimTest("test_number_scale_rounds_silently", "NUMBER-SCALE");
  claimTest("test_unquoted_identifiers_fold_upper", "IDENT-UPPERCASE");
  claimTest("test_identifier_limit_is_bytes", "IDENT-128-BYTES");
  claimTest("test_limit_is_rejected", "LIMIT-UNSUPPORTED");
  claimTest("test_rownum_applies_before_order_by", "ROWNUM-BEFORE-ORDER");
  claimTest("test_rownum_greater_than_one_is_empty", "ROWNUM-GT-EMPTY");
  claimTest("test_ddl_commits_prior_dml", "DDL-IMPLICIT-COMMIT");
  claimTest("test_uncommitted_change_is_invisible", "READ-CONSISTENCY");
  claimTest("test_serializable_raises_08177", "SERIALIZABLE-08177");
  claimTest("test_in_list_limit_23ai", "IN-LIST-LIMIT");
  claimTest("test_boolean_column_23ai", "BOOLEAN-23AI");
  claimTest("test_select_without_from_23ai", "NO-FROM-23AI");
  claimTest("test_identity_always_rejects_value", "IDENTITY-ALWAYS");
  claimTest("test_identity_resync_with_limit_value", "IDENTITY-RESYNC");
  claimTest("test_merge_duplicate_source_key", "MERGE-DUP-SOURCE");
  claimTest("test_literals_create_distinct_cursors", "BIND-CURSOR-SHARING");
  claimTest("test_sqlplus_exit_code_hides_errors", "SQLPLUS-EXIT-CODE");
  claimTest("test_sqlplus_ampersand_swallows_next_line", "SQLPLUS-AMPERSAND");
  claimTest("test_sqlplus_drops_long_lines", "SQLPLUS-LINE-LIMIT");
});

describe("ClaimsList", () => {
  test("test_every_reproduction_is_listed", () => {
    const claims = (JSON.parse(readFileSync(join(SKILL, "tests", "claims.json"), "utf8")) as { claims: Array<{ id: string }> }).claims;
    expect(claims.map((c) => c.id).sort()).toEqual(Object.keys(v.EXPECT).sort());
  });

  test("test_missing_env_is_reported_not_crashed", () => {
    const saved = process.env[v.ENV];
    delete process.env[v.ENV];
    try {
      expect(() => v.command()).toThrow(v.OracleUnavailable);
    } finally {
      if (saved !== undefined) process.env[v.ENV] = saved;
    }
  });
});
