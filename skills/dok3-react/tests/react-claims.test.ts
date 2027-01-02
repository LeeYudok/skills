// SKILL.md 단언을 실제 react@19 로 재현한다 (이슈 #201).
// npm install 이 필요하므로 YD_REACT_VERIFY=1 일 때만 돈다.
import { describe, expect, test } from "bun:test";
import * as v from "../scripts/verify-react-claims.ts";

const shouldSkip = process.env.YD_REACT_VERIFY !== "1" || Boolean(v.unavailable());

function claimTest(name: string, claim: string): void {
  test.skipIf(shouldSkip)(
    name,
    () => {
      const [obs, ok] = v.run(claim);
      expect(ok, `${claim} 가 react ${v.PINNED.react} 에서 문서와 다르다: ${JSON.stringify(obs)}`).toBe(true);
    },
    180_000,
  );
}

describe("ReactClaims", () => {
  claimTest("test_derived_state_computed_in_render", "DERIVED-IN-RENDER");
  claimTest("test_strictmode_runs_effect_twice", "STRICT-EFFECT-TWICE");
  claimTest("test_strictmode_double_run_is_dev_only", "STRICT-DEV-ONLY");
  claimTest("test_late_response_overwrites_without_cleanup", "ASYNC-RACE");
  claimTest("test_index_key_misattaches_state", "INDEX-KEY");
  claimTest("test_changing_key_resets_state", "KEY-RESET");
  claimTest("test_inline_component_remounts_each_render", "INLINE-COMPONENT");
  claimTest("test_ref_is_plain_prop", "REF-AS-PROP");
  claimTest("test_ref_callback_cleanup_runs", "REF-CLEANUP");
  claimTest("test_use_reads_conditionally", "USE-CONDITIONAL");
  claimTest("test_use_action_state_works_in_spa", "USE-ACTION-STATE-SPA");
  claimTest("test_jsx_text_is_escaped", "TEXT-ESCAPED");
  claimTest("test_inner_html_is_not_escaped", "INNERHTML-RAW");
  claimTest("test_react_neutralizes_javascript_url", "JS-URL");
  claimTest("test_lint_flags_missing_dependency", "LINT-MISSING-DEP");
  claimTest("test_lint_blocks_conditional_hook", "LINT-HOOK-CONDITIONAL");
  claimTest("test_sequential_await_is_slower_than_promise_all", "WATERFALL");
  claimTest("test_deferred_value_lags_one_render", "DEFERRED-VALUE");
  claimTest("test_memo_defeated_by_fresh_object", "MEMO-FRESH-OBJECT");
});
