"""Control panel env contract: python3 -B -m unittest discover -s tools -p test_control_panel_env.py

Failure inventory: the panel env accepts settings that change Node/Next/AWS behaviour,
a non-loopback or plaintext public API origin, preview sign-in, weak or shared secrets,
or shell syntax; a missing object fails coordinator downloads before the panel is
configured; a provider failure other than "absent" is mistaken for absence and
removes a working file; an absent object leaves a stale panel configured; errors
echo secrets. Only AWS and the TLS helper are simulated. Use sudo on Linux for the
installation cases; validation and absence detection run anywhere.
"""

import argparse
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import factory_credentials as credentials


TOKEN = "synthetic-management-token-0123456789abcdef"
SECRET = "synthetic-session-secret-0123456789abcdef"
SETTINGS = {
    "FACTORY_UI_URL": "https://factory.example.com",
    "FACTORY_UI_GOOGLE_CLIENT_ID": "123456789012-synthetic0abc.apps.googleusercontent.com",
    "FACTORY_UI_GOOGLE_CLIENT_SECRET": "GOCSPX-synthetic_client-secret",
    "FACTORY_UI_SESSION_SECRET": SECRET,
    "FACTORY_API_ORIGIN": "http://127.0.0.1:3213",
    "FACTORY_CONTROL_PLANE_TOKEN": TOKEN,
    "FACTORY_UI_DEMO": "0",
}


def payload(settings=None, extra=""):
    lines = [f"{name}={value}" for name, value in (settings or SETTINGS).items()]
    return ("# Synthetic control panel\n" + "\n".join(lines) + "\n" + extra).encode()


class ControlPanelValidation(unittest.TestCase):
    def test_accepts_the_documented_settings_without_rewriting(self):
        data = payload()
        self.assertEqual(credentials.validate(credentials.CONTROL_PANEL_OBJECT, data), data)
        without_demo = {name: value for name, value in SETTINGS.items() if name != "FACTORY_UI_DEMO"}
        credentials.validate(credentials.CONTROL_PANEL_OBJECT, payload(without_demo))

    def test_publish_choices_include_the_object(self):
        self.assertIn(credentials.CONTROL_PANEL_OBJECT, credentials.OBJECTS)

    def test_refuses_unsafe_shapes_with_payload_independent_errors(self):
        cases = {
            "node-options": payload(extra="NODE_OPTIONS=--require=/tmp/x.js\n"),
            "aws": payload(extra="AWS_ACCESS_KEY_ID=AKIASYNTHETIC\n"),
            "hostname": payload(extra="HOSTNAME=0.0.0.0\n"),
            "tls-bypass": payload(extra="NODE_TLS_REJECT_UNAUTHORIZED=0\n"),
            "duplicate": payload(extra=f"FACTORY_CONTROL_PLANE_TOKEN={TOKEN}\n"),
            "missing": payload({name: value for name, value in SETTINGS.items()
                                if name != "FACTORY_UI_GOOGLE_CLIENT_SECRET"}),
            "quoted": payload({**SETTINGS, "FACTORY_UI_SESSION_SECRET": f'"{SECRET}"'}),
            "spaced": payload({**SETTINGS, "FACTORY_UI_SESSION_SECRET": SECRET + " x"}),
            "indented": b"  " + payload(),
            "carriage-return": payload().replace(b"\n", b"\r\n"),
            "interpolation": payload({**SETTINGS, "FACTORY_UI_SESSION_SECRET": "$(" + SECRET + ")"}),
            "demo": payload({**SETTINGS, "FACTORY_UI_DEMO": "1"}),
            "public-http-api": payload({**SETTINGS, "FACTORY_API_ORIGIN": "http://10.0.0.10:3213"}),
            "worker-port-api": payload({**SETTINGS, "FACTORY_API_ORIGIN": "https://127.0.0.1:3212"}),
            "http-ui": payload({**SETTINGS, "FACTORY_UI_URL": "http://factory.example.com"}),
            "ui-path": payload({**SETTINGS, "FACTORY_UI_URL": "https://factory.example.com/x"}),
            "ui-port": payload({**SETTINGS, "FACTORY_UI_URL": "https://factory.example.com:8443"}),
            "client-id": payload({**SETTINGS, "FACTORY_UI_GOOGLE_CLIENT_ID": "synthetic"}),
            "short-token": payload({**SETTINGS, "FACTORY_CONTROL_PLANE_TOKEN": "short"}),
            "shared-secret": payload({**SETTINGS, "FACTORY_UI_SESSION_SECRET": TOKEN}),
            "nul": payload() + b"\0",
        }
        for name, data in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(credentials.CredentialError) as raised:
                    credentials.validate(credentials.CONTROL_PANEL_OBJECT, data)
                self.assertNotIn("synthetic", str(raised.exception))


class AbsentObjectDetection(unittest.TestCase):
    def command(self, code, message):
        script = f"import sys; sys.stdout.write('{{}}'); sys.stderr.write({message!r}); sys.exit({code})"
        return [sys.executable, "-c", script]

    def test_only_missing_or_denied_objects_count_as_absent(self):
        for error in ("NoSuchKey", "AccessDenied", "404", "403"):
            with self.subTest(error=error):
                message = f"\nAn error occurred ({error}) when calling the GetObject operation: synthetic"
                self.assertIsNone(credentials.run(self.command(254, message), absent=True))
        self.assertEqual(credentials.run(self.command(0, ""), absent=True), b"{}")
        for message, absent in (("An error occurred (InternalError) synthetic", True),
                                ("Could not connect to the endpoint URL", True),
                                ("An error occurred (NoSuchKey) synthetic", False)):
            with self.subTest(message=message, absent=absent):
                with self.assertRaises(credentials.CredentialError) as raised:
                    credentials.run(self.command(254, message), absent=absent)
                self.assertNotIn("synthetic", str(raised.exception))


@unittest.skipUnless(os.geteuid() == 0 and sys.platform == "linux", "requires root on Linux")
class ControlPanelDownload(unittest.TestCase):
    def setUp(self):
        previous_umask = os.umask(0o077)
        self.addCleanup(os.umask, previous_umask)
        self.temp = tempfile.TemporaryDirectory(prefix="factory-control-panel-contract-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o755)
        self.private = self.root / "factory"
        self.private.mkdir(mode=0o700)
        self.panel = self.private / "control-panel.env"
        self.object = payload()
        self.failure = None
        self.requested = []
        self.addCleanup(patch.stopall)
        patch.object(credentials, "check_target", self.target).start()
        patch.object(credentials, "tls_tool", return_value={
            "installed_directory": "/etc/factory/tls/leaf-" + "a" * 32}).start()

    @staticmethod
    def target(args):
        args.bucket = "factory-credentials-123456789012-eu-west-1"

    def provider(self, args, *command, absent=False):
        key = command[command.index("--key") + 1]
        self.requested.append(key)
        claims = {"exp": time.time() + 3600,
                  "https://api.openai.com/auth": {"chatgpt_account_id": "acct", "user_id": "user"}}
        segment = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
        objects = {
            "codex/auth.json": json.dumps({"auth_mode": "chatgpt", "tokens": {
                "access_token": "e30." + segment + ".sig", "account_id": "acct"}}).encode(),
            "github/token": ("ghp_" + "S" * 36 + "\n").encode(),
            "coordinator/runtime.env": f"FACTORY_CONTROL_PLANE_TOKEN={TOKEN}\n".encode(),
            "tls/ca.crt": b"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            "tls/coordinator.crt": b"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            "tls/coordinator.key": b"-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
        }
        if key == credentials.CONTROL_PANEL_OBJECT:
            self.assertTrue(absent)
            if self.failure == "absent":
                return None
            if self.failure == "provider":
                raise credentials.CredentialError("Provider/tool operation failed.")
            Path(command[-1]).write_bytes(self.object)
            return b"{}"
        Path(command[-1]).write_bytes(objects[key])
        return b"{}"

    def download(self, consumer="coordinator"):
        args = argparse.Namespace(
            account_id="123456789012", region="eu-west-1", profile=None, consumer=consumer,
            runtime_env=str(self.private / "runtime.env"), codex_dir=str(self.private / "codex"),
            github_dir=str(self.private / "github"), tls_dir="/etc/factory/tls",
            tls_hostname="coordinator.internal" if consumer == "coordinator" else None,
            tls_ca_sha256=None if consumer == "coordinator" else "a" * 64,
            runtime_user="1000", qa_envs=False, qa_deployments=False,
            control_panel_env=str(self.panel),
        )
        output = io.StringIO()
        with patch.object(credentials, "aws", self.provider), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            credentials.download(args)
        self.assertNotIn(TOKEN, output.getvalue())
        self.assertNotIn(SECRET, output.getvalue())
        return json.loads(output.getvalue())

    def test_present_object_installs_root_only_and_absent_object_unconfigures(self):
        receipt = self.download()
        self.assertEqual(receipt["control_panel_env"], str(self.panel))
        self.assertEqual(self.panel.read_bytes(), self.object)
        info = self.panel.lstat()
        self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (0, 0, 0o600))
        self.failure = "absent"
        receipt = self.download()
        self.assertIsNone(receipt["control_panel_env"])
        self.assertFalse(self.panel.exists())
        # Absent again with nothing installed is still a successful coordinator download.
        self.assertIsNone(self.download()["control_panel_env"])

    def test_invalid_object_or_provider_failure_preserves_the_installed_file(self):
        self.download()
        for failure, data in (("provider", payload()), (None, payload(extra="NODE_OPTIONS=x\n"))):
            with self.subTest(failure=failure):
                self.failure, self.object = failure, data
                with self.assertRaises(credentials.CredentialError):
                    self.download()
                self.assertEqual(self.panel.read_bytes(), payload())

    def test_worker_consumer_cannot_request_the_panel(self):
        with self.assertRaises(credentials.CredentialError):
            self.download(consumer="worker")
        self.assertEqual(self.requested, [])


if __name__ == "__main__":
    unittest.main()
