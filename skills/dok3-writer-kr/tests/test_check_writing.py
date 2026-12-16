"""Python 호환 계층 check_writing.py 의 테스트 (stdlib only).

검사기 자체의 판정은 go/ 의 Go 테스트가 본다 (#331).
"""

import importlib.util
import io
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


if __name__ == "__main__":
    unittest.main()
