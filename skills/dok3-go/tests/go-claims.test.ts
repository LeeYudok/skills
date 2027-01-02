// SKILL.md 단언을 실제 Go 툴체인으로 재현한다 (이슈 #201).
import { describe, expect, test } from "bun:test";
import * as v from "../scripts/verify-go-claims.ts";

function claimTest(name: string, claim: string): void {
  const why = v.skipReason(claim);
  test.skipIf(Boolean(why))(name, () => {
    const [obs, ok] = v.run(claim);
    expect(ok, `${claim} 가 이 Go 에서 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
  }, 30_000);
}

describe("GoClaims", () => {
  claimTest("test_typed_nil_makes_error_non_nil", "TYPED-NIL");
  claimTest("test_percent_w_keeps_is_and_as", "ERRORS-WRAP-W");
  claimTest("test_percent_v_breaks_chain", "ERRORS-WRAP-V");
  claimTest("test_loopvar_is_per_iteration_in_go122", "LOOPVAR-122");
  claimTest("test_loopvar_is_shared_when_go_mod_says_121", "LOOPVAR-OLD");
  claimTest("test_mux_method_and_wildcard", "MUX-METHOD-WILDCARD");
  claimTest("test_mux_specific_pattern_wins", "MUX-SPECIFIC-WINS");
  claimTest("test_mux_pathvalue_is_decoded", "MUX-PATHVALUE-DECODED");
  claimTest("test_embed_without_match_fails_build", "EMBED-NO-MATCH");
  claimTest("test_embed_cannot_climb_parent", "EMBED-PARENT");
  claimTest("test_embed_skips_dot_underscore_unless_all", "EMBED-HIDDEN");
  claimTest("test_defer_in_loop_waits_for_function_end", "DEFER-IN-LOOP");
  claimTest("test_append_may_share_backing_array", "APPEND-ALIAS");
  claimTest("test_json_nil_slice_is_null", "JSON-NIL-SLICE");
  claimTest("test_os_root_rejects_escape", "OS-ROOT");
  claimTest("test_symlink_bypasses_lexical_check", "SYMLINK-BYPASS");
  claimTest("test_vet_flags_newer_stdlib_api", "VET-STDVERSION-ASTYPE");
  claimTest("test_waitgroup_go_needs_go125", "WG-GO");
});
