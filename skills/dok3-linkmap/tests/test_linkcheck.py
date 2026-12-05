"""dok3-linkmap: run the Go linkcheck tests and its mutation eval (#310).

Skips when no Go toolchain is installed; .github/workflows/linkmap.yml runs the
same checks with Go installed and no skips.
"""
import os
import shutil
import subprocess
import unittest
from pathlib import Path

GO_DIR = Path(__file__).resolve().parents[1] / "go"


def go(*args):
    env = {**os.environ, "GOPROXY": "off", "GOSUMDB": "off", "GOFLAGS": "-mod=mod", "CGO_ENABLED": "0"}
    return subprocess.run(["go", *args], cwd=GO_DIR, env=env, capture_output=True, text=True, timeout=600)


@unittest.skipIf(shutil.which("go") is None, "go toolchain not installed")
class Linkcheck(unittest.TestCase):
    def test_go_tests(self):
        r = go("test", "-count=1", "./...")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_mutation_eval_kills_every_mutant(self):
        r = go("run", "./mutation")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("mutation score:", r.stdout)


if __name__ == "__main__":
    unittest.main()
