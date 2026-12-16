"""Python 호환 계층과 Upstage 교정·요약 스크립트의 테스트 (stdlib only, 네트워크 없음).

검사기 자체의 판정은 go/ 의 Go 테스트가 본다 (#331).
"""

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

SKILL = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL / "scripts"))


def load(name):
    spec = importlib.util.spec_from_file_location(name, SKILL / "scripts" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod   # dataclass 가 모듈을 sys.modules 에서 찾는다
    spec.loader.exec_module(mod)
    return mod


cw = load("check_writing")


class CompatLayer(unittest.TestCase):
    """기존 python3 check_writing.py 명령은 Go 검사기와 같은 결과와 종료 코드를 낸다."""

    def test_python_cli_matches_native_and_preserves_exit_code(self):
        import subprocess
        binary = os.environ.get("CHECK_WRITING_BIN")
        rules = str(SKILL / "references" / "banned-expressions.md")
        native = [binary, "--rules", rules] if binary else ["bash", str(SKILL / "scripts" / "check-writing")]
        text = "배포를 완료함."
        result = subprocess.run([sys.executable, str(SKILL / "scripts" / "check_writing.py"), "-"],
                                input=text, text=True, capture_output=True)
        direct = subprocess.run([*native, "-"], input=text, text=True, capture_output=True)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (direct.returncode, direct.stdout, direct.stderr))


class MorphOption(unittest.TestCase):
    """--morph 는 kiwipiepy 가 있을 때만 돈다 (#132). CI 는 kiwipiepy 를 깔지 않는다."""

    TEXT = "확인할 건 값이 다르다는 게 문제라는 걸 아는지다.\n"

    def run_morph(self, modules):
        with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False, encoding="utf-8") as f:
            f.write(self.TEXT)
        self.addCleanup(os.unlink, f.name)
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(sys.modules, modules), redirect_stdout(out), redirect_stderr(err):
            code = cw.main(["--morph", "--strict", f.name])
        return code, out.getvalue(), err.getvalue()

    def test_morph_is_skipped_without_kiwipiepy(self):
        code, out, err = self.run_morph({"kiwipiepy": None})
        self.assertEqual(code, 0)
        self.assertIn("kiwipiepy 가 없어 형태소 검사를 건너뛴다", err)
        self.assertNotIn("형태소 참고", out)

    def test_morph_counts_contracted_bound_nouns(self):
        from types import ModuleType, SimpleNamespace

        class FakeKiwi:
            def split_into_sents(self, text, return_tokens=False):
                forms = ["건", "것", "거"] if "건" in text else []  # kiwipiepy 가 준말을 푼 꼴
                tokens = [SimpleNamespace(form=form, tag="NNB") for form in forms]
                return [SimpleNamespace(text=text, tokens=tokens)]

        fake = ModuleType("kiwipiepy")
        fake.Kiwi = FakeKiwi
        code, out, _err = self.run_morph({"kiwipiepy": fake})
        self.assertEqual(code, 0, "참고는 --strict 에서도 종료 코드를 바꾸지 않는다")
        self.assertIn("[의존명사(형태소)] '3회'", out)
        self.assertIn("형태소 참고 1건", out)


class UpstageGuards(unittest.TestCase):
    """네트워크 없이 확인할 수 있는 안전장치만 본다."""

    def setUp(self):
        self.up = load("upstage_proofread")
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp))

    def run_main(self, text, env):
        path = Path(self.tmp) / "in.md"
        path.write_text(text, encoding="utf-8")
        err = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), redirect_stderr(err), redirect_stdout(io.StringIO()):
            with mock.patch.object(self.up, "call", side_effect=AssertionError("네트워크 호출 금지")):
                code = self.up.main([str(path)])
        return code, err.getvalue()

    def test_secret_is_not_sent(self):
        code, err = self.run_main("토큰은 glpat-abcdefghijklmnop 이다.", {"UPSTAGE_API_KEY": "x", "HOME": self.tmp})
        self.assertEqual(code, 2)
        self.assertIn("보내지 않는다", err)

    def test_native_checker_failure_is_reported_without_network(self):
        with mock.patch.object(self.up.check_writing, "load_rules", side_effect=RuntimeError("native checker unavailable")):
            code, err = self.run_main("본문이다.", {"UPSTAGE_API_KEY": "x", "HOME": self.tmp})
        self.assertEqual(code, 2)
        self.assertIn("native checker unavailable", err)

    def test_missing_key(self):
        code, err = self.run_main("본문이다.", {"HOME": self.tmp})
        self.assertEqual(code, 2)
        self.assertIn("UPSTAGE_API_KEY", err)

    def test_doc_style_follows_majority_ending(self):
        polite = "설치는 두 가지입니다. 심링크를 만듭니다. 결과는 백필이 늦다."
        plain = "백필이 늦다. 쿼리가 느리다. 설치합니다."
        self.assertEqual(self.up.doc_style(polite), self.up.STYLE_POLITE)
        self.assertEqual(self.up.doc_style(plain), self.up.STYLE_PLAIN)
        self.assertEqual(self.up.doc_style("```\n코드\n```"), self.up.STYLE_DOC)

    def test_retry_when_errors_remain(self):
        calls = []

        def fake(key, system, user, max_tokens):
            calls.append(user)
            return "백필 작업에 있어서 늦다." if len(calls) == 1 else "백필 작업이 늦다."

        path = Path(self.tmp) / "in.md"
        path.write_text("백필 작업에 있어서 늦어지고 있는 중이다.", encoding="utf-8")
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"UPSTAGE_API_KEY": "x"}), \
                mock.patch.object(self.up, "call", side_effect=fake), \
                redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = self.up.main([str(path)])
        self.assertEqual(len(calls), 2, "오류가 남으면 한 번 더 고쳐야 한다")
        self.assertIn("에 있어서", calls[1])
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue().strip(), "백필 작업이 늦다.")


class UpstageSummary(unittest.TestCase):
    """upstage_summarize.py — 네트워크 없이 call 을 바꿔 끼워 흐름만 본다 (#118)."""

    SOURCE = "2026-11-14 에 `closed_at` 인덱스를 추가한다(#418). 하루 4,000건씩 약 153일이 걸린다."

    def setUp(self):
        self.sm = load("upstage_summarize")
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp))

    def run_main(self, text, fake, args=(), env=None):
        path = Path(self.tmp) / "src.md"
        path.write_text(text, encoding="utf-8")
        out, err = io.StringIO(), io.StringIO()
        # env 를 주면 환경을 비운다(실제 키가 새어 들지 않게). 기본은 검사기 실행에 PATH 가 필요해 유지한다.
        environ = mock.patch.dict(os.environ, env, clear=True) if env else mock.patch.dict(os.environ, {"UPSTAGE_API_KEY": "x"})
        with environ, mock.patch.object(self.sm, "call", side_effect=fake), redirect_stdout(out), redirect_stderr(err):
            code = self.sm.main([str(path), *args])
        return code, out.getvalue().strip(), err.getvalue()

    def test_summary_secret_is_not_sent(self):
        code, _, err = self.run_main("토큰 ghp_abcdef 이다.", AssertionError("네트워크 호출 금지"))
        self.assertEqual(code, 2)
        self.assertIn("보내지 않는다", err)

    def test_summary_missing_key(self):
        code, _, err = self.run_main("본문이다.", AssertionError("네트워크 호출 금지"), env={"HOME": self.tmp})
        self.assertEqual(code, 2)
        self.assertIn("UPSTAGE_API_KEY", err)

    def test_lines_must_be_positive(self):
        code, _, err = self.run_main("본문이다.", AssertionError("네트워크 호출 금지"), args=["--lines", "0"])
        self.assertEqual(code, 2)
        self.assertIn("--lines", err)

    def test_retry_on_source_errors_then_keep_first_lines(self):
        calls = []

        def fake(key, system, user, max_tokens):
            calls.append((system, user))
            if len(calls) == 1:
                return "- 2026-11-15 에 인덱스를 추가한다(#419).\n- 둘째다.\n- 셋째다.\n- 넷째다."
            return "- 2026-11-14 에 인덱스를 추가한다(#418).\n- 하루 4,000건씩 약 153일이 걸린다.\n- 셋째다.\n- 넷째다."

        code, out, err = self.run_main(self.SOURCE, fake)
        self.assertEqual(len(calls), 2, "오류가 남으면 한 번 더 고쳐야 한다")
        self.assertIn("결론", calls[0][0], "줄 역할을 시스템 프롬프트에 넣는다")
        self.assertIn("#419", calls[1][1])
        self.assertIn(self.SOURCE, calls[1][1], "재시도에는 원문을 붙인다")
        self.assertEqual(code, 0, err)
        self.assertEqual(out.splitlines(), ["- 2026-11-14 에 인덱스를 추가한다(#418).",
                                            "- 하루 4,000건씩 약 153일이 걸린다.", "- 셋째다."])

    def test_empty_summary_retries_and_is_never_success(self):
        replies = iter(["", ""])
        code, out, err = self.run_main(self.SOURCE, lambda *args: next(replies))
        self.assertEqual(code, 1)
        self.assertIn("빈 요약", err)
        self.assertEqual(out, "")
        replies = iter(["", "- 인덱스를 추가한다."])
        code, out, err = self.run_main(self.SOURCE, lambda *args: next(replies))
        self.assertEqual(code, 0, err)
        self.assertEqual(out, "- 인덱스를 추가한다.")

    def test_long_source_is_summarized_in_parts(self):
        paragraphs = ["첫째 단락이다. " * 4, "둘째 단락이다. " * 4, "셋째 단락이다. " * 4]
        calls = []

        def fake(key, system, user, max_tokens):
            calls.append(user)
            return "- 단락을 요약했다."

        with mock.patch.object(self.sm, "CHUNK_CHARS", 60):
            code, out, _ = self.run_main("\n\n".join(paragraphs), fake)
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 4, "부분 3번 + 합치기 1번")
        self.assertIn("1/3", calls[0])
        self.assertIn("부분별로 요약한", calls[3])

    def test_chunks_keep_text_within_limit(self):
        text = "\n\n".join(["가" * 30, "나" * 30, "다" * 150])
        parts = self.sm.chunks(text, limit=70)
        self.assertTrue(all(len(p) <= 70 for p in parts), [len(p) for p in parts])
        self.assertEqual("".join(parts).replace("\n", ""), text.replace("\n", ""))


class CustomEndpoint(unittest.TestCase):
    """WRITER_LLM_BASE_URL — 폐쇄망의 OpenAI 호환 엔드포인트 (#137). 실제 네트워크는 쓰지 않는다."""

    BASE = "http://llm.internal:8000/v1"

    def setUp(self):
        self.up = load("upstage_proofread")
        self.sm = load("upstage_summarize")
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp))
        self.requests = []

    def urlopen(self, req, timeout=None):
        self.requests.append(req)
        return io.BytesIO(json.dumps({"choices": [{"message": {"content": "백필 작업이 늦다."}}]}).encode())

    def run_main(self, module, text, extra, args=()):
        path = Path(self.tmp) / "in.md"
        path.write_text(text, encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if not k.startswith("WRITER_LLM") and k != "UPSTAGE_API_KEY"}
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env | {"HOME": self.tmp} | extra, clear=True), \
                mock.patch.object(self.up.urllib.request, "urlopen", side_effect=self.urlopen), \
                redirect_stdout(out), redirect_stderr(err):
            code = module.main([str(path), *args])
        return code, out.getvalue().strip(), err.getvalue()

    def test_base_url_replaces_upstage(self):
        code, out, err = self.run_main(self.up, "백필 작업이 늦어지고 있는 중이다.",
                                       {"WRITER_LLM_BASE_URL": self.BASE + "/", "WRITER_LLM_MODEL": "qwen", "UPSTAGE_API_KEY": "upstage-key"})
        self.assertEqual((code, out), (0, "백필 작업이 늦다."), err)
        self.assertTrue(self.requests)
        for req in self.requests:
            self.assertEqual(req.full_url, self.BASE + "/chat/completions")
            self.assertNotIn("upstage", req.full_url)
            self.assertIsNone(req.get_header("Authorization"), "Upstage 키를 다른 호스트로 보내지 않는다")
            self.assertEqual(json.loads(req.data)["model"], "qwen")

    def test_base_url_sends_its_own_key(self):
        code, _, err = self.run_main(self.up, "백필 작업이 늦다.",
                                     {"WRITER_LLM_BASE_URL": self.BASE, "WRITER_LLM_MODEL": "qwen", "WRITER_LLM_API_KEY": "internal"})
        self.assertEqual(code, 0, err)
        self.assertEqual(self.requests[0].get_header("Authorization"), "Bearer internal")

    def test_base_url_requires_model(self):
        code, _, err = self.run_main(self.up, "본문이다.", {"WRITER_LLM_BASE_URL": self.BASE})
        self.assertEqual(code, 2)
        self.assertIn("WRITER_LLM_MODEL", err)
        self.assertEqual(self.requests, [])

    def test_secret_is_blocked_on_custom_endpoint(self):
        for module in (self.up, self.sm):
            code, _, err = self.run_main(module, "토큰은 glpat-abcdefghijklmnop 이다.",
                                         {"WRITER_LLM_BASE_URL": self.BASE, "WRITER_LLM_MODEL": "qwen"})
            self.assertEqual(code, 2)
            self.assertIn("보내지 않는다", err)
        self.assertEqual(self.requests, [])

    def test_default_endpoint_is_upstage(self):
        code, _, err = self.run_main(self.up, "백필 작업이 늦다.", {"UPSTAGE_API_KEY": "upstage-key"})
        self.assertEqual(code, 0, err)
        self.assertEqual(self.requests[0].full_url, self.up.API)
        self.assertEqual(self.requests[0].get_header("Authorization"), "Bearer upstage-key")
        self.assertEqual(json.loads(self.requests[0].data)["model"], self.up.MODEL)

    def test_summary_uses_custom_endpoint_without_key(self):
        code, out, err = self.run_main(self.sm, "백필 작업이 늦다. 원인은 쿼리다.",
                                       {"WRITER_LLM_BASE_URL": self.BASE, "WRITER_LLM_MODEL": "qwen"}, args=["--lines", "1"])
        self.assertEqual((code, out), (0, "백필 작업이 늦다."), err)
        self.assertEqual({req.full_url for req in self.requests}, {self.BASE + "/chat/completions"})


if __name__ == "__main__":
    unittest.main()
