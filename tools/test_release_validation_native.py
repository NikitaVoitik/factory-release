"""Opt-in native/root release validation, using the real Docker and browser suites.

Failure inventory: root-owned image-suite artifacts can prevent the nonroot
browser suite from starting; a failed suite must not leave a success receipt.
The mocked guard tests cannot exercise the real Unix identity/report handoff.
Run on a prepared, isolated Linux x64 host with FACTORY_RELEASE_NATIVE_SMOKE=1,
FACTORY_CONTAINER_IMAGE, FACTORY_RELEASE_REVISION and FACTORY_RELEASE_USER set.
No model turns or provider credentials are needed.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent


@unittest.skipUnless(os.environ.get("FACTORY_RELEASE_NATIVE_SMOKE") == "1",
                     "Opt-in prepared native Linux/root release proof")
class NativeReleaseContract(unittest.TestCase):
    def test_root_image_suite_hands_off_to_nonroot_browser_suite(self):
        self.assertEqual(os.geteuid(), 0)
        self.assertEqual(os.uname().sysname, "Linux")
        with tempfile.TemporaryDirectory(prefix="factory-native-receipt-") as directory:
            proof = Path(directory) / "proof.json"
            result = subprocess.run([
                sys.executable, str(ROOT / "tools/validate-release.py"),
                "--image", os.environ["FACTORY_CONTAINER_IMAGE"],
                "--revision", os.environ["FACTORY_RELEASE_REVISION"],
                "--user", os.environ["FACTORY_RELEASE_USER"],
                "--output", str(proof),
            ], cwd=ROOT, capture_output=True, text=True, timeout=900)
            diagnostic = proof.with_name(proof.name + ".failure.log")
            if result.returncode and diagnostic.exists():
                retained = ROOT / "native-validation.failure.log"
                shutil.copyfile(diagnostic, retained)
                retained.chmod(0o600)
            self.assertEqual(result.returncode, 0, result.stderr)
            receipt = json.loads(proof.read_text())
            self.assertEqual(receipt["status"], "validated-not-deployed")
            self.assertEqual(receipt["suites"], ["image-deployment", "native-browser"])
            self.assertEqual(receipt["modelTurns"], 0)
            # Independent test results verify that neither real suite was skipped.
            for suite, expected in (("image-deployment", 9), ("native-browser", 2)):
                report = json.loads(Path(receipt["artifacts"][suite], "results.json").read_text())
                self.assertEqual(report["stats"]["expected"], expected)
                self.assertEqual(report["stats"]["skipped"], 0)
                self.assertEqual(report["stats"]["unexpected"], 0)
            print(json.dumps(receipt, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
