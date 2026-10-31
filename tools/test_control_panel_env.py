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
import subprocess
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


def github_app_payload():
    key = subprocess.run(
        ["openssl", "genrsa", "2048"], check=True,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ).stdout.decode()
    return json.dumps({"appId": "1234567", "privateKey": key}).encode()


# Failure inventory: wrong/missing app IDs, non-RSA/encrypted/malformed keys, public or linked
# sources, unsafe source locations, payload leakage, and worker consumption. Download failure
# must preserve the installed credential; optional absence must remove it. Keys below are
# generated transient fixtures, never real credentials or committed PEM material.
class GitHubAppPublication(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="factory-github-app-contract-")
        self.addCleanup(self.temp.cleanup)
        self.source = Path(self.temp.name) / "app.pem"
        self.data = github_app_payload()
        self.source.write_text(json.loads(self.data)["privateKey"])
        self.source.chmod(0o600)
        self.args = argparse.Namespace(
            account_id="123456789012", region="eu-west-1", profile="synthetic-operator",
            bucket="factory-credentials-123456789012-eu-west-1",
            app_id="1234567", private_key_source=str(self.source),
        )
        self.uploaded = []

    def provider(self, args, *command):
        self.assertEqual(command[:2], ("s3api", "put-object"))
        self.assertEqual(command[command.index("--key") + 1], "coordinator/github-app.json")
        self.assertEqual(command[command.index("--server-side-encryption") + 1], "AES256")
        staged = Path(command[command.index("--body") + 1])
        self.assertEqual(stat.S_IMODE(staged.stat().st_mode), 0o600)
        self.uploaded.append(staged.read_bytes())
        return b"{}"

    def publish(self):
        output = io.StringIO()
        with patch.object(credentials, "check_target"), \
                patch.object(credentials.platform, "system", return_value="Darwin"), \
                patch.object(credentials, "aws", self.provider), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            credentials.publish_github_app(self.args)
        self.assertNotIn(self.source.read_text(), output.getvalue())
        self.assertNotIn(str(self.source), output.getvalue())

    def test_publishes_app_id_and_real_multiline_key_as_one_private_object(self):
        self.publish()
        self.assertEqual(len(self.uploaded), 1)
        self.assertEqual(json.loads(self.uploaded[0]), json.loads(self.data))

    def test_publication_keeps_the_designated_mac_and_explicit_profile_boundary(self):
        for system, profile in (("Linux", "synthetic-operator"), ("Darwin", None)):
            with self.subTest(system=system, profile=profile):
                self.args.profile = profile
                with patch.object(credentials.platform, "system", return_value=system), \
                        patch.object(credentials, "aws") as provider:
                    with self.assertRaises(credentials.CredentialError):
                        credentials.publish_github_app(self.args)
                    provider.assert_not_called()

    def test_invalid_id_key_or_source_never_reaches_provider(self):
        valid_key = self.source.read_bytes()
        cases = [
            ("0", valid_key, 0o600), ("1234567\n", valid_key, 0o600),
            ("9007199254740992", valid_key, 0o600),
            ("1234567", b"not a key", 0o600),
            ("1234567", b"-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----\n", 0o600),
            ("1234567", valid_key, 0o644),
        ]
        for app_id, key, mode in cases:
            with self.subTest(app_id=app_id, mode=mode):
                self.args.app_id = app_id
                self.source.write_bytes(key)
                self.source.chmod(mode)
                with self.assertRaises(credentials.CredentialError):
                    self.publish()
                self.assertEqual(self.uploaded, [])
        self.source.chmod(0o600)
        self.source.write_bytes(valid_key)
        link = self.source.with_name("linked.pem")
        link.symlink_to(self.source)
        self.args.private_key_source = str(link)
        with self.assertRaises((credentials.CredentialError, OSError)):
            self.publish()
        self.assertEqual(self.uploaded, [])

    def test_rejects_non_rsa_keys_and_unexpected_bundle_fields(self):
        ec = subprocess.run(
            ["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ).stdout.decode()
        for value in (
            {"appId": "1234567", "privateKey": ec},
            {**json.loads(self.data), "NODE_OPTIONS": "unsafe"},
        ):
            with self.subTest(fields=list(value)):
                with self.assertRaises(credentials.CredentialError):
                    credentials.validate("coordinator/github-app.json", json.dumps(value).encode())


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
        self.app_object = None
        self.app_failure = None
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
        if key == "coordinator/github-app.json":
            self.assertTrue(absent)
            if self.app_failure == "provider":
                raise credentials.CredentialError("Provider/tool operation failed.")
            if self.app_object is None:
                return None
            Path(command[-1]).write_bytes(self.app_object)
            return b"{}"
        Path(command[-1]).write_bytes(objects[key])
        return b"{}"

    def download(self, consumer="coordinator", github_app=False):
        args = argparse.Namespace(
            account_id="123456789012", region="eu-west-1", profile=None, consumer=consumer,
            runtime_env=str(self.private / "runtime.env"), codex_dir=str(self.private / "codex"),
            github_dir=str(self.private / "github"), tls_dir="/etc/factory/tls",
            tls_hostname="coordinator.internal" if consumer == "coordinator" else None,
            tls_ca_sha256=None if consumer == "coordinator" else "a" * 64,
            runtime_user="1000", qa_envs=False, qa_deployments=False,
            control_panel_env=str(self.panel),
            github_app_file=str(self.private / "github-app.json") if github_app else None,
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

    def test_app_bundle_is_runtime_readonly_and_absence_unconfigures(self):
        self.app_object = github_app_payload()
        receipt = self.download(github_app=True)
        installed = self.private / "github-app.json"
        self.assertEqual(receipt["github_app_file"], str(installed))
        self.assertEqual(installed.read_bytes(), self.app_object)
        info = installed.stat()
        self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (1000, 1000, 0o400))
        self.app_object = None
        receipt = self.download(github_app=True)
        self.assertIsNone(receipt["github_app_file"])
        self.assertFalse(installed.exists())

    def test_bad_app_bundle_or_provider_error_preserves_previous_key(self):
        self.app_object = github_app_payload()
        self.download(github_app=True)
        installed = self.private / "github-app.json"
        original = installed.read_bytes()
        for failure, data in (("provider", self.app_object), (None, b'{"privateKey":"invalid"}')):
            with self.subTest(failure=failure):
                self.app_failure, self.app_object = failure, data
                with self.assertRaises(credentials.CredentialError):
                    self.download(github_app=True)
                self.assertEqual(installed.read_bytes(), original)

    def test_worker_cannot_request_app_bundle(self):
        with self.assertRaises(credentials.CredentialError):
            self.download(consumer="worker", github_app=True)
        self.assertEqual(self.requested, [])


if __name__ == "__main__":
    unittest.main()
