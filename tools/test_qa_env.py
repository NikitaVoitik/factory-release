"""Private QA env contract; use sudo for the real Unix permission cases.

Failure inventory: publishing rejects ordinary dotenv data; downloading executes
or changes values; invalid/provider-failed downloads replace a working file;
the QA app GitHub Packages token is missing, worker-readable or a new S3 object;
symlinks/hardlinks/unsafe directories redirect or expose secrets; the worker UID
can read the installation; diagnostics contain payloads. Only AWS is simulated
in download tests. Filesystem validation and replacement use the production tool.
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


PAYLOAD = b"# Synthetic staging configuration\nDB_PASS='synthetic-qa-secret $(false)'\nAPP_PORT=3000\n"
KEY = "qa-env/server.env"


class QaEnvValidation(unittest.TestCase):
    def test_preserves_dotenv_bytes_without_interpretation(self):
        for key in ("qa-env/client.env", "qa-env/server.env", "qa-env/parser.env",
                    "qa-env/social-data-package.env", "operator-env/factory.env"):
            with self.subTest(key=key):
                self.assertEqual(credentials.validate(key, PAYLOAD), PAYLOAD)

    def test_invalid_data_has_payload_independent_errors(self):
        for payload in (b"", b"bad\0secret", b"\xffsecret", b"x" * (credentials.LIMIT + 1)):
            with self.subTest(payload_length=len(payload)):
                with self.assertRaises(credentials.CredentialError) as raised:
                    credentials.validate(KEY, payload)
                self.assertNotIn("secret", str(raised.exception))


@unittest.skipUnless(os.geteuid() == 0 and sys.platform == "linux", "requires root on Linux")
class QaEnvDownload(unittest.TestCase):
    def setUp(self):
        previous_umask = os.umask(0o077)
        self.addCleanup(os.umask, previous_umask)
        self.temp = tempfile.TemporaryDirectory(prefix="factory-qa-env-contract-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.root.chmod(0o755)
        self.destination = self.root / "qa-env" / "server.env"
        self.args = argparse.Namespace(account_id="123456789012", region="eu-west-1", profile=None,
                                       repository="server")
        self.requests = []
        self.payload = PAYLOAD
        self.fail = False
        self.addCleanup(patch.stopall)
        patch.object(credentials, "QA_ENV_DIRECTORY", self.destination.parent).start()
        patch.object(credentials, "check_target", self.target).start()
        patch.object(credentials, "aws", self.provider).start()

    def target(self, args):
        args.bucket = "factory-credentials-123456789012-eu-west-1"

    def provider(self, args, *command):
        self.requests.append(command)
        if self.fail:
            raise credentials.CredentialError("Provider/tool operation failed.")
        self.assertEqual(command[:2], ("s3api", "get-object"))
        self.assertEqual(command[command.index("--key") + 1], "qa-env/" + self.args.repository + ".env")
        self.assertEqual(command[command.index("--expected-bucket-owner") + 1], self.args.account_id)
        Path(command[-1]).write_bytes(self.payload)
        return b"{}"

    def download(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            credentials.download_qa_env(self.args)
        self.assertNotIn("synthetic-qa-secret", output.getvalue())

    def test_download_is_root_only_and_replacement_is_atomic(self):
        for repository in ("client", "parser", "social-data-package"):
            self.args.repository = repository
            self.download()
            self.assertEqual((self.destination.parent / (repository + ".env")).read_bytes(), PAYLOAD)
        self.args.repository = "server"
        self.download()
        self.assertEqual(self.destination.read_bytes(), PAYLOAD)
        for path, mode in ((self.destination.parent, 0o700), (self.destination, 0o600)):
            info = path.lstat()
            self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (0, 0, mode))
        # Use the kernel to prove an ordinary nonroot agent identity cannot read.
        denied = subprocess.run(
            [sys.executable, "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).read_bytes()", str(self.destination)],
            user=65534, group=65534, extra_groups=[], capture_output=True,
        )
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn(b"PermissionError", denied.stderr)
        self.assertNotIn(b"synthetic-qa-secret", denied.stdout + denied.stderr)
        self.payload = b"DB_PASS=replacement-synthetic\n"
        self.download()
        self.assertEqual(self.destination.read_bytes(), self.payload)
        self.assertEqual(len(self.requests), 5)
        self.assertEqual(sorted(p.name for p in self.destination.parent.iterdir()),
                         ["client.env", "parser.env", "server.env", "social-data-package.env"])

    def test_failed_download_preserves_previous_installation(self):
        self.download()
        for invalid, provider_failure in ((b"\0bad", False), (PAYLOAD, True)):
            with self.subTest(provider_failure=provider_failure):
                self.payload, self.fail = invalid, provider_failure
                with self.assertRaises(credentials.CredentialError):
                    self.download()
                self.assertEqual(self.destination.read_bytes(), PAYLOAD)

    def test_deployment_key_has_private_directory_under_traversable_runtime_root(self):
        shared = self.root / "private-runtime"
        shared.mkdir(mode=0o750)
        os.chown(shared, 0, 65534)
        shared.chmod(0o750)
        # Match the deployed root: the worker group traverses to its auth homes.
        # The deployment credential's real configured path must have its own leaf.
        destination = shared / credentials.QA_DEPLOYMENT_FILE.relative_to("/etc/factory-private")
        original = shared.stat()
        payload = b'{"vercelToken":"synthetic-deployment-key","targets":[]}'
        credentials.install(destination, payload, 0, 0, 0o600,
                            dir_uid=0, dir_gid=0, dir_mode=0o700)
        self.assertEqual(destination.read_bytes(), payload)
        current = shared.stat()
        self.assertEqual((current.st_uid, current.st_gid, stat.S_IMODE(current.st_mode)),
                         (original.st_uid, original.st_gid, stat.S_IMODE(original.st_mode)))
        for path, mode in ((destination.parent, 0o700), (destination, 0o600)):
            info = path.stat()
            self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (0, 0, mode))
        for mode in ("r", "r+"):
            denied = subprocess.run(
                [sys.executable, "-c", "import sys; open(sys.argv[1],sys.argv[2])",
                 str(destination), mode], user=65534, group=65534, extra_groups=[], capture_output=True,
            )
            self.assertNotEqual(denied.returncode, 0)
            self.assertIn(b"PermissionError", denied.stderr)
            self.assertNotIn(b"synthetic-deployment-key", denied.stdout + denied.stderr)

    def test_refuses_redirected_or_exposed_installation(self):
        for hazard in ("parent-symlink", "file-symlink", "hardlink", "public-directory", "public-file"):
            with self.subTest(hazard=hazard):
                if self.destination.parent.exists():
                    for path in self.destination.parent.iterdir():
                        path.unlink()
                    self.destination.parent.rmdir()
                elif self.destination.parent.is_symlink():
                    self.destination.parent.unlink()
                other = self.root / "other"
                other.mkdir(mode=0o700, exist_ok=True)
                target = other / "unchanged"
                target.write_bytes(b"unchanged")
                target.chmod(0o600)
                if hazard == "parent-symlink":
                    self.destination.parent.symlink_to(other)
                else:
                    self.destination.parent.mkdir(mode=0o700)
                    if hazard == "file-symlink":
                        self.destination.symlink_to(target)
                    elif hazard == "hardlink":
                        os.link(target, self.destination)
                    elif hazard == "public-directory":
                        self.destination.parent.chmod(0o755)
                    else:
                        self.destination.write_bytes(b"unchanged")
                        self.destination.chmod(0o644)
                with self.assertRaises((credentials.CredentialError, OSError)):
                    self.download()
                self.assertEqual(target.read_bytes(), b"unchanged")
                if self.destination.parent.is_symlink():
                    self.destination.parent.unlink()

    def worker_download(self, *, qa_envs):
        # Full worker sync with synthetic objects; only AWS and the TLS helper are simulated.
        token = "ghp_" + "S" * 36
        claims = {"exp": time.time() + 3600,
                  "https://api.openai.com/auth": {"chatgpt_account_id": "acct", "user_id": "user"}}
        segment = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
        objects = {
            "codex/auth.json": json.dumps({"auth_mode": "chatgpt", "tokens": {
                "access_token": "e30." + segment + ".sig", "account_id": "acct"}}).encode(),
            "github/token": (token + "\n").encode(),
            "worker/runtime.env": b"FACTORY_SYNTHETIC=1\n",
            "tls/ca.crt": b"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            "worker/codex-config.toml": b"[mcp_servers.agentmail]\n",
            "worker/playwright-secrets.env": b"PRODUCT_STAGING_QA_EMAIL=qa@example.com\nPRODUCT_STAGING_QA_PASSWORD=synthetic\n",
            **{key: PAYLOAD for key in credentials.QA_ENV_OBJECTS},
        }
        requested = []

        def provider(args, *command):
            key = command[command.index("--key") + 1]
            requested.append(key)
            Path(command[-1]).write_bytes(objects[key])
            return b"{}"

        private = self.root / "private"
        private.mkdir(mode=0o750, exist_ok=True)
        args = argparse.Namespace(
            account_id="123456789012", region="eu-west-1", profile=None, consumer="worker",
            runtime_env=str(private / "runtime.env"), codex_dir=str(private / "codex"),
            github_dir=str(private / "github"), tls_dir="/etc/factory/tls", tls_hostname=None,
            tls_ca_sha256="a" * 64, runtime_user="65534", qa_envs=qa_envs, qa_deployments=False,
        )
        output = io.StringIO()
        with patch.object(credentials, "aws", provider), \
                patch.object(credentials, "tls_tool", return_value={"installed_directory": "/etc/factory/tls"}), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            credentials.download(args)
        self.assertNotIn(token, output.getvalue())
        self.assertIn(token, (private / "github" / "hosts.yml").read_text())
        return token, requested

    def test_worker_qa_envs_install_packages_token_root_only(self):
        token, requested = self.worker_download(qa_envs=True)
        # Reuses the existing github/token object: no new S3 key or IAM permission.
        self.assertEqual(requested.count("github/token"), 1)
        self.assertNotIn("qa-env/github-packages.token", requested)
        installed = self.destination.parent / "github-packages.token"
        self.assertEqual(installed.read_bytes(), token.encode())
        for path, mode in ((installed.parent, 0o700), (installed, 0o600)):
            info = path.lstat()
            self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), (0, 0, mode))
        denied = subprocess.run(
            [sys.executable, "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).read_bytes()", str(installed)],
            user=65534, group=65534, extra_groups=[], capture_output=True,
        )
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn(b"PermissionError", denied.stderr)
        self.assertNotIn(token.encode(), denied.stdout + denied.stderr)
        self.assertEqual(sorted(p.name for p in installed.parent.iterdir()), [
            "client.env", "github-packages.token", "parser.env", "server.env", "social-data-package.env",
        ])

    def test_worker_without_qa_envs_installs_no_packages_token(self):
        self.worker_download(qa_envs=False)
        self.assertFalse(self.destination.parent.exists())

    def test_packages_token_refuses_exposed_existing_installation(self):
        installed = self.destination.parent / "github-packages.token"
        self.destination.parent.mkdir(mode=0o700)
        installed.write_bytes(b"unchanged")
        installed.chmod(0o644)
        with self.assertRaises(credentials.CredentialError):
            self.worker_download(qa_envs=True)
        self.assertEqual(installed.read_bytes(), b"unchanged")

    def test_nonroot_download_refused_before_provider_access(self):
        with patch.object(os, "geteuid", return_value=65534):
            with self.assertRaises(credentials.CredentialError):
                self.download()
        self.assertEqual(self.requests, [])

    def test_operator_backup_and_traversal_are_not_qa_downloads(self):
        for repository in ("factory", "../server", "server/other"):
            with self.subTest(repository=repository):
                self.args.repository = repository
                with self.assertRaises(credentials.CredentialError):
                    self.download()
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
