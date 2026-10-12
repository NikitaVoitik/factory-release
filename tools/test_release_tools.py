"""Release failure inventory, written before the tools:

An immutable ECR tag may point to an attestation instead of the runnable image.
Reject wrong revision/platform/config bytes and never treat a digest alone as
verification. Native proof must reject ARM/emulation before running suites, use
the prepared Chromium environment, and require both suites to pass. It must not
pull from ECR, change IAM, or drain the production coordinator.
"""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
REVISION = "a" * 40
REGISTRY = "123456789012.dkr.ecr.us-east-2.amazonaws.com"


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "tools" / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.tool = load("publish-coordinator-image")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.source = "factory-coordinator:" + REVISION
        self.config = json.dumps({
            "architecture": "amd64", "os": "linux",
            "config": {"Labels": {"org.opencontainers.image.revision": REVISION}},
        }).encode()
        self.manifest = {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                       "digest": digest(self.config), "size": len(self.config)},
            "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                       "digest": "sha256:" + "b" * 64, "size": 123}],
        }
        self.calls = []
        self.pushed_platform = False
        self.argv = ["--source-image", self.source, "--revision", REVISION,
                     "--registry", REGISTRY, "--region", "us-east-2",
                     "--tag", "release-test", "--archive", str(self.base / "image.tar")]

    def run_command(self, command, **kwargs):
        self.calls.append(command)
        output = ""
        if command[:3] == ["docker", "image", "save"]:
            archive = Path(command[command.index("--output") + 1])
            entries = {"manifest.json": json.dumps([
                {"Config": "config.json", "RepoTags": [self.source], "Layers": []}
            ]).encode(), "config.json": self.config}
            with tarfile.open(archive, "w") as result:
                for name, data in entries.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    result.addfile(info, io.BytesIO(data))
        elif command[:2] == ["docker", "push"]:
            self.pushed_platform = command[2:4] == ["--platform", "linux/amd64"]
            pushed = self.manifest | {"config": {
                "mediaType": "application/vnd.oci.image.config.v1+json",
                "digest": digest(self.config), "size": len(self.config),
            }}
            output = "release-test: digest: " + digest(json.dumps(pushed).encode()) + " size: 1234"
        elif command[:3] == ["aws", "ecr", "describe-images"]:
            manifest = dict(self.manifest)
            if not self.pushed_platform:
                # Reproduce the escaped immutable-tag failure: a plain push
                # leaves an attestation at the tag, not the runnable config.
                manifest["config"] = {"mediaType": "application/vnd.oci.empty.v1+json",
                                      "digest": "sha256:" + "c" * 64, "size": 2}
            raw = json.dumps(manifest)
            output = json.dumps({"imageDetails": [{"imageDigest": digest(raw.encode()),
                "imageManifestMediaType": manifest["mediaType"],
                "artifactMediaType": manifest["config"]["mediaType"]}]})
        else:
            self.assertEqual(command[:2], ["docker", "tag"])
        return subprocess.CompletedProcess(command, 0, output, "")

    def invoke(self):
        output, errors = io.StringIO(), io.StringIO()
        with mock.patch.object(self.tool.subprocess, "run", side_effect=self.run_command), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = self.tool.main(self.argv)
        return code, output.getvalue(), errors.getvalue()

    def test_publication_selects_runnable_platform_and_verifies_remote_push_digest(self):
        code, output, _ = self.invoke()
        self.assertEqual(code, 0)
        proof = json.loads(output)
        self.assertTrue(self.pushed_platform)
        self.assertEqual(proof["imageConfigDigest"], digest(self.config))
        self.assertEqual(proof["revision"], REVISION)
        self.assertTrue(proof["image"].startswith(REGISTRY + "/factory-coordinator@sha256:"))
        self.assertEqual(proof["archiveSha256"], hashlib.sha256(
            (self.base / "image.tar").read_bytes()).hexdigest())

    def test_wrong_revision_and_platform_fail_before_publishing(self):
        original = self.config
        for changes in ({"architecture": "arm64"}, {"os": "windows"},
                        {"config": {"Labels": {"org.opencontainers.image.revision": "d" * 40}}}):
            with self.subTest(changes=changes):
                self.calls = []
                archive = self.base / "image.tar"
                archive.unlink(missing_ok=True)
                config = json.loads(original) | changes
                self.config = json.dumps(config).encode()
                code, output, _ = self.invoke()
                self.assertNotEqual(code, 0)
                self.assertEqual(output, "")
                self.assertFalse(any(call[:2] == ["docker", "push"] for call in self.calls))

    def test_wrong_remote_config_and_artifact_manifest_are_not_release_receipts(self):
        for config in ({"mediaType": "application/vnd.oci.empty.v1+json",
                        "digest": "sha256:" + "c" * 64, "size": 2},
                       self.manifest["config"] | {"digest": "sha256:" + "d" * 64}):
            with self.subTest(config=config):
                (self.base / "image.tar").unlink(missing_ok=True)
                self.manifest["config"] = config
                code, output, _ = self.invoke()
                self.assertNotEqual(code, 0)
                self.assertEqual(output, "")

    def test_provider_failure_does_not_print_private_output_or_emit_success(self):
        with mock.patch.object(self.tool.subprocess, "run", side_effect=
                               subprocess.CalledProcessError(1, "docker", output="private-token")):
            output, errors = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                self.assertNotEqual(self.tool.main(self.argv), 0)
        self.assertEqual(output.getvalue(), "")
        self.assertNotIn("private-token", errors.getvalue())


class NativeValidationTests(unittest.TestCase):
    def setUp(self):
        self.tool = load("validate-release")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.tool.ROOT = self.base
        self.browser = self.base / "qa-browser.env"
        self.executable = self.base / "chromium"
        self.executable.write_text("#!/bin/sh\nexit 0\n")
        self.executable.chmod(0o755)
        self.browser.write_text('export PLAYWRIGHT_MCP_EXECUTABLE_PATH="' + str(self.executable) + '"\n')
        self.output = self.base / "proof.json"
        self.calls = []
        self.user = pwd.getpwuid(os.getuid())
        self.argv = ["--image", "factory-coordinator:" + REVISION, "--revision", REVISION,
                     "--browser-env", str(self.browser), "--output", str(self.output)]
        self.daemon_arch = "x86_64"
        self.failure = None

    def run_command(self, command, **kwargs):
        self.calls.append((command, kwargs))
        output = ""
        if command[:2] == ["docker", "info"]:
            output = json.dumps({"OSType": "linux", "Architecture": self.daemon_arch})
        elif command[:3] == ["docker", "image", "inspect"]:
            output = json.dumps([{"Id": "sha256:" + "e" * 64, "Os": "linux",
                                  "Architecture": "amd64", "Config": {"Labels": {
                                      "org.opencontainers.image.revision": REVISION}}}])
        else:
            self.assertEqual(command[:3], ["pnpm", "exec", "playwright"])
            if any(path.endswith("qa-browser-runtime.spec.ts") for path in command):
                environment = kwargs["env"]
                self.assertEqual(environment["PLAYWRIGHT_MCP_BROWSER"], "chromium")
                self.assertEqual(environment["PLAYWRIGHT_MCP_HEADLESS"], "true")
                self.assertEqual(environment["PLAYWRIGHT_MCP_SANDBOX"], "true")
                self.assertEqual(environment["PLAYWRIGHT_MCP_EXECUTABLE_PATH"], str(self.executable))
                self.assertNotIn("SLACK_BOT_TOKEN", environment)
                self.assertNotIn("AWS_SECRET_ACCESS_KEY", environment)
            if self.failure and self.failure in command:
                raise subprocess.CalledProcessError(1, command, output="private-worker-data")
        return subprocess.CompletedProcess(command, 0, output, "")

    def invoke(self, system="Linux", machine="x86_64"):
        output, errors = io.StringIO(), io.StringIO()
        with mock.patch.object(self.tool.platform, "system", return_value=system), \
                mock.patch.object(self.tool.platform, "machine", return_value=machine), \
                mock.patch.object(self.tool.os, "geteuid", return_value=self.user.pw_uid), \
                mock.patch.object(self.tool.subprocess, "run", side_effect=self.run_command), \
                mock.patch.dict(os.environ, {"SLACK_BOT_TOKEN": "private-token",
                                             "AWS_SECRET_ACCESS_KEY": "private-key"}), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = self.tool.main(self.argv)
        return code, output.getvalue(), errors.getvalue()

    def test_arm_host_and_emulated_docker_are_rejected_before_suites(self):
        for system, machine in [("Darwin", "arm64"), ("Linux", "aarch64")]:
            with self.subTest(system=system, machine=machine):
                self.calls = []
                self.assertNotEqual(self.invoke(system, machine)[0], 0)
                self.assertEqual(self.calls, [])
        self.daemon_arch = "aarch64"
        self.assertNotEqual(self.invoke()[0], 0)
        self.assertFalse(any(call[0][0] == "pnpm" for call in self.calls))
        self.assertFalse(self.output.exists())

    def test_native_suites_use_prepared_browser_without_ecr_or_production_drain(self):
        self.assertEqual(self.invoke()[0], 0)
        proof = json.loads(self.output.read_text())
        self.assertEqual(proof["revision"], REVISION)
        self.assertEqual(proof["modelTurns"], 0)
        self.assertEqual(proof["suites"], ["image-deployment", "native-browser"])
        self.assertEqual(sum(call[0][0] == "pnpm" for call in self.calls), 2)
        self.assertTrue(all(call[0][0] in {"docker", "pnpm"} for call in self.calls))

    def test_either_failed_suite_prevents_a_success_receipt(self):
        for failure in ["tests/api/coordinator-container.spec.ts",
                        "tests/api/qa-browser-runtime.spec.ts"]:
            with self.subTest(failure=failure):
                self.calls = []
                self.failure = failure
                code, _, errors = self.invoke()
                self.assertNotEqual(code, 0)
                self.assertFalse(self.output.exists())
                self.assertNotIn("private-worker-data", errors)

    def test_failed_child_preserves_private_diagnostics_without_public_output(self):
        self.failure = "tests/api/coordinator-container.spec.ts"
        code, output, errors = self.invoke()
        self.assertNotEqual(code, 0)
        self.assertFalse(self.output.exists())
        self.assertNotIn("private-worker-data", output + errors)
        diagnostic = self.output.with_name(self.output.name + ".failure.log")
        self.assertEqual(diagnostic.stat().st_mode & 0o777, 0o600)
        self.assertIn("private-worker-data", diagnostic.read_text())

    def test_suites_keep_separate_report_locations(self):
        self.assertEqual(self.invoke()[0], 0)
        proof = json.loads(self.output.read_text())
        image, browser = [kwargs["env"] for command, kwargs in self.calls
                          if command[0] == "pnpm"]
        self.assertNotEqual(image["FACTORY_QA_ARTIFACT_DIR"], browser["FACTORY_QA_ARTIFACT_DIR"])
        for suite, environment in (("image-deployment", image), ("native-browser", browser)):
            folder = Path(proof["artifacts"][suite])
            self.assertEqual(environment["PLAYWRIGHT_JSON_OUTPUT_FILE"], str(folder / "results.json"))
            self.assertEqual(environment["PLAYWRIGHT_HTML_OUTPUT_DIR"], str(folder / "html"))
            self.assertEqual(environment["FACTORY_QA_ARTIFACT_DIR"], str(folder / "tests"))

    def test_missing_browser_and_wrong_archive_hash_fail_before_suites(self):
        self.executable.unlink()
        self.assertNotEqual(self.invoke()[0], 0)
        self.assertFalse(any(call[0][0] == "pnpm" for call in self.calls))
        self.assertFalse(self.output.exists())
        self.executable.write_text("#!/bin/sh\nexit 0\n")
        self.executable.chmod(0o755)
        archive = self.base / "image.tar"
        archive.write_bytes(b"corrupted image archive")
        self.argv += ["--archive", str(archive), "--archive-sha256", "f" * 64]
        self.calls = []
        self.assertNotEqual(self.invoke()[0], 0)
        self.assertFalse(any(call[0][:2] == ["docker", "load"] for call in self.calls))
        self.assertFalse(self.output.exists())

    def test_preflight_checks_readiness_without_running_suites_or_writing_release_proof(self):
        self.argv += ["--preflight"]
        self.assertEqual(self.invoke()[0], 0)
        self.assertFalse(any(call[0][0] == "pnpm" for call in self.calls))
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
