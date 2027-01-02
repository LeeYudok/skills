// SKILL.md 단언을 실제 typescript·bun 으로 재현한다.
// npm install 이 필요하므로 YD_TS_VERIFY=1 일 때만 돈다.
import { describe, expect, test } from "bun:test";
import * as v from "../scripts/verify-typescript-claims.ts";

const shouldSkip = process.env.YD_TS_VERIFY !== "1" || Boolean(v.unavailable());

function claimTest(name: string, claim: string): void {
  test.skipIf(shouldSkip)(
    name,
    () => {
      const [obs, ok] = v.run(claim);
      expect(ok, `${claim} 가 ${v.versions()} 에서 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
    },
    180_000,
  );
}

describe("TypeScriptClaims", () => {
  claimTest("test_bun_run_and_build_skip_type_check", "BUN-NO-TYPECHECK");
  claimTest("test_tsc_reports_the_error_bun_ignored", "TSC-CATCHES");
  claimTest("test_tsc_rejects_files_next_to_tsconfig", "TSC-PROJECT-CONFIG");
  claimTest("test_bun_build_target_defaults_to_browser", "BUN-BUILD-TARGET");
  claimTest("test_bun_api_builds_for_browser_but_fails_without_bun", "BUN-API-IN-BROWSER");
  claimTest("test_cast_compiles_but_value_is_wrong", "CAST-NOT-VALIDATION");
  claimTest("test_non_null_assertion_compiles_but_throws", "NONNULL-NOT-VALIDATION");
  claimTest("test_exact_optional_property_types_flags_explicit_undefined", "EXACT-OPTIONAL");
  claimTest("test_no_unchecked_indexed_access_flags_unsafe_index", "UNCHECKED-INDEX");
  claimTest("test_late_response_overwrites_without_guard", "ASYNC-RACE");
  claimTest("test_generation_guard_keeps_latest", "ASYNC-GUARD");
  claimTest("test_abort_controller_cancels_pending_fetch", "ABORT-CONTROLLER");
  claimTest("test_ok_status_with_empty_body_fails_to_parse", "EMPTY-BODY-200");
});
