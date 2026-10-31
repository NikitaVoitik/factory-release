"""Offline regression: python3 -m unittest discover -s tools -p 'test_prepare_coordinator_host.py'.

Failure inventory: a configured control panel does not enable evidence page links at its
URL, stale or retired evidence link keys survive preparation, an unsafe panel URL reaches
the runtime, or refusal prints credential-bearing input; an optional control panel env is not installed
privately, survives removal of its S3 object, or is installed with a management
token that differs from the coordinator's runtime.env. Host identity and external commands are mocked;
metadata parsing, env parsing, merging, and configuration publication are real.
"""

import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import stat
import tempfile
import unittest
from unittest.mock import patch

import prepare_coordinator_host as prepare


IMAGE = "example.test/factory@sha256:" + "a" * 64
PANEL_URL = "https://factory.example.test"
PAGE_KEY = "FACTORY_QA_EVIDENCE_PAGE_ORIGIN"
RETIRED_KEYS = ("FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET", "FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN")
SYNTHETIC_SECRET = "synthetic-secret-not-a-credential"
PANEL_TOKEN = "synthetic-management-token-not-a-credential"


def metadata():
    return {
        "account_id": "123456789012",
        "region": "eu-west-1",
        "coordinator_instance": "i-" + "a" * 17,
        "worker_instance": "i-" + "b" * 17,
        "worker_id": "slot-1",
        "evidence_bucket": "synthetic-evidence",
        "bootstrap_kms_key_arn": "arn:aws:kms:eu-west-1:123456789012:key/synthetic",
        "worker_origin": "https://worker.internal:3212",
        "coordinator_private_ip": "10.0.0.10",
    }


class CoordinatorPreparationContracts(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve()
        self.resources = self.root / "resources.json"

    def write_metadata(self, item):
        self.resources.write_text(json.dumps({"factory_runtime_resources": {"value": item}}))

    def prepare_runtime(self, item, panel_token=None, runtime_token=PANEL_TOKEN, panel_url=PANEL_URL):
        self.write_metadata(item)
        base = self.root / "factory"
        base.mkdir(mode=0o700, exist_ok=True)
        (base / "host.env").write_text("")
        (base / "host.env").chmod(0o600)
        tls = base / "tls" / "synthetic"
        tls.mkdir(parents=True, exist_ok=True)
        release = self.root / "os-release"
        release.write_text("ID=amzn\nVERSION_ID=2023\n")
        lock = self.root / "deployment.lock"
        original_lstat, original_fstat = Path.lstat, os.fstat

        def root_owned(info):
            fields = list(info)
            fields[4] = 0
            return os.stat_result(fields)

        def host_path(value):
            return {
                "/etc/factory": base,
                "/etc/os-release": release,
                "/run/lock/factory-deployment.lock": lock,
            }.get(str(value), Path(value))

        def host_command(arguments, environment=None, timeout=30):
            if arguments[0] == "systemctl":
                return "inactive\n" if arguments[1] == "show" else ""
            if arguments[0] == "docker":
                return ""
            if arguments[0] == "/usr/sbin/ip":
                return '[{"addr_info":[{"local":"10.0.0.10"}]}]'
            if arguments[0] == sys.executable and arguments[2] == "download":
                staged = Path(arguments[arguments.index("--runtime-env") + 1])
                # The key is a separate panel-only file, never merged into either env file.
                self.assertIn("--github-app-file", arguments)
                app_file = Path(arguments[arguments.index("--github-app-file") + 1])
                self.assertEqual(app_file, base / "github-app.json")
                staged.write_text(
                    "FACTORY_CODEX_CLOUD_ENVIRONMENT_ID=synthetic\n"
                    "FACTORY_CODEX_CLOUD_BASE_BRANCH=main\n"
                    f"SYNTHETIC_TOKEN={SYNTHETIC_SECRET}\n"
                    "".join(f"{key}=stale\n" for key in RETIRED_KEYS)
                    + f"{PAGE_KEY}=https://stale.invalid\n"
                    f"FACTORY_CONTROL_PLANE_TOKEN={runtime_token}\n"
                    "FACTORY_CONTROL_PLANE_PORT=4000\n"
                )
                staged.chmod(0o600)
                receipt = {"tls_directory": str(tls)}
                if "--control-panel-env" in arguments:
                    panel = Path(arguments[arguments.index("--control-panel-env") + 1])
                    self.assertEqual(panel.parent, staged.parent)
                    receipt["control_panel_env"] = None
                    if panel_token is not None:
                        panel.write_text(f"FACTORY_UI_URL={panel_url}\n"
                                         f"FACTORY_CONTROL_PLANE_TOKEN={panel_token}\n")
                        panel.chmod(0o600)
                        receipt["control_panel_env"] = str(panel)
                return json.dumps(receipt)
            raise AssertionError("Unexpected host command")

        output = io.StringIO()
        with (
            patch.object(prepare, "Path", side_effect=host_path),
            patch.object(Path, "lstat", lambda path: root_owned(original_lstat(path))),
            patch.object(os, "fstat", lambda fd: root_owned(original_fstat(fd))),
            patch.object(os, "geteuid", return_value=0),
            patch.object(prepare.platform, "system", return_value="Linux"),
            patch.object(prepare.platform, "machine", return_value="x86_64"),
            patch.object(prepare, "root_managed_tool"),
            patch.object(prepare, "run", side_effect=host_command),
            patch.object(sys, "argv", ["prepare", "--resources-json", str(self.resources), "--image", IMAGE]),
            contextlib.redirect_stdout(output),
            contextlib.redirect_stderr(output),
        ):
            prepare.main()
        self.assertNotIn(SYNTHETIC_SECRET, output.getvalue())
        self.assertNotIn(PANEL_TOKEN, output.getvalue())
        result = json.loads(output.getvalue())
        self.assertEqual(result["status"], "prepared-not-deployed")
        self.panel_status = result["control_panel"]
        return dict(line.split("=", 1) for line in (base / "runtime.env").read_text().splitlines())

    def test_control_panel_url_enables_evidence_pages_and_stale_keys_are_removed(self):
        enabled = self.prepare_runtime(metadata(), panel_token=PANEL_TOKEN)
        self.assertEqual(enabled[PAGE_KEY], PANEL_URL)
        self.assertEqual(enabled["FACTORY_QA_EVIDENCE_BUCKET"], "synthetic-evidence")
        self.assertEqual(enabled["SYNTHETIC_TOKEN"], SYNTHETIC_SECRET)
        # The native Cloud bridge adopts renewed Codex logins from this pinned owner's bucket.
        self.assertEqual(enabled["FACTORY_CREDENTIALS_ACCOUNT_ID"], "123456789012")
        for key in RETIRED_KEYS:
            self.assertNotIn(key, enabled)
        # Retired S3 download metadata no longer enables anything, and is not a refusal.
        legacy = {**metadata(), "evidence_download_origin": "https://legacy.example.test"}
        for disabled in (metadata(), legacy):
            with self.subTest(metadata=disabled):
                settings = self.prepare_runtime(disabled)
                self.assertNotIn(PAGE_KEY, settings)
                for key in RETIRED_KEYS:
                    self.assertNotIn(key, settings)

    def test_optional_control_panel_env_is_private_token_matched_and_removable(self):
        panel = self.root / "factory" / "control-panel.env"
        self.prepare_runtime(metadata(), panel_token=PANEL_TOKEN)
        self.assertEqual(self.panel_status, "configured")
        self.assertIn(f"FACTORY_CONTROL_PLANE_TOKEN={PANEL_TOKEN}", panel.read_text())
        self.assertEqual(stat.S_IMODE(panel.stat().st_mode), 0o600)
        settings = self.prepare_runtime(metadata(), panel_token=PANEL_TOKEN)
        # deploy-host.sh owns the listener address; runtime.env keeps only the shared token.
        self.assertEqual(settings["FACTORY_CONTROL_PLANE_TOKEN"], PANEL_TOKEN)
        self.assertNotIn("FACTORY_CONTROL_PLANE_PORT", settings)
        with self.assertRaises(prepare.Refusal) as refused:
            self.prepare_runtime(metadata(), panel_token=PANEL_TOKEN, runtime_token="other-token")
        self.assertEqual(str(refused.exception), "control-panel-token-mismatch")
        self.assertIn(PANEL_TOKEN, panel.read_text())
        self.prepare_runtime(metadata())
        self.assertEqual(self.panel_status, "not-configured")
        self.assertFalse(panel.exists())

    def test_unsafe_control_panel_url_is_refused_before_publication(self):
        for url in (
            "", "http://example.test", "https://",
            f"https://{SYNTHETIC_SECRET}:password@example.test",
            "https://@example.test", "https://example.test/evidence",
            "https://example.test/", "https://example.test?token=" + SYNTHETIC_SECRET,
            "https://example.test#", "https://example.test:invalid",
            "https://example.test:99999", " https://example.test",
            "https://example.test:443", "https://example.test:08443",
        ):
            with self.subTest(url=url):
                with self.assertRaises(prepare.Refusal) as refused:
                    self.prepare_runtime(metadata(), panel_token=PANEL_TOKEN, panel_url=url)
                self.assertEqual(str(refused.exception), "control-panel-url")
                self.assertNotIn(SYNTHETIC_SECRET, str(refused.exception))
                self.assertFalse((self.root / "factory" / "runtime.env").exists())


if __name__ == "__main__":
    unittest.main()
