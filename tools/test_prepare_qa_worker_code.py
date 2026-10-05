"""Code-only release failure inventory, before implementation:

Changed dependency/tool inputs, wrong selected release/identity, unsafe paths,
active unit/descendants, runtime drift, occupied destination, broken native ABI,
and activity appearing during preparation must refuse without changing the
service, credentials, evidence, caches or boot fence. Success must reuse the
real prepared dependency tree and support a safe retry without downloads.
"""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import types
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
CONTRACT = ("Dockerfile", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
            "tools/prepare-qa-worker.sh")
BOOT = "12345678-1234-1234-1234-123456789abc"


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class CodeOnlyPreparationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Keep checked ancestry in the repository, not world-writable /tmp.
        cls.temp = tempfile.TemporaryDirectory(dir=ROOT / "tools")
        cls.addClassCleanup(cls.temp.cleanup)
        cls.base = Path(cls.temp.name)
        cls.old = cls.base / "prepared"
        cls.old.mkdir()
        cls.dependencies = cls.old / "node_modules"
        cls.dependencies.mkdir()
        package = json.loads((ROOT / "package.json").read_text())
        for name, version in (package["dependencies"] | package["devDependencies"]).items():
            directory = cls.dependencies / name
            directory.mkdir(parents=True)
            (directory / "package.json").write_text(json.dumps({"version": version}))
        # Exercise the actual Node/native-addon boundary, not a mocked ABI probe.
        sqlite = (ROOT / "node_modules/better-sqlite3").resolve()
        destination = cls.dependencies / "better-sqlite3"
        shutil.copytree(sqlite, destination, dirs_exist_ok=True)
        for name in CONTRACT:
            (cls.old / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, cls.old / name)

    def setUp(self):
        self.helper = load(ROOT / "tools/prepare-qa-worker-code.py", "code_only")
        self.host = load(ROOT / "src/recovery/native-host.py", "native_host")
        self.host.ROOT_UID = self.host.WORKER_UID = os.getuid()
        self.target = Path(tempfile.mkdtemp(dir=self.base))
        self.addCleanup(shutil.rmtree, self.target)
        for name in CONTRACT:
            (self.target / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, self.target / name)
        source = self.target / "src/worker/reusable-worker-main.ts"
        source.parent.mkdir(parents=True)
        source.write_text("// supplied release\n")
        self.workspace = self.base / "workspace"
        self.workspace.mkdir(exist_ok=True)
        self.chromium = self.target / "chromium"
        self.chromium.write_text("prepared browser")
        self.chromium.chmod(0o700)
        self.config = self.base / "service.json"
        self.original = {
            "user": "factory-qa", "uid": os.getuid(), "gid": os.getgid(),
            "home": str(self.base), "factory_root": str(self.old),
            "workspace_root": str(self.workspace),
            "tool_bin": "/opt/product-factory-qa/bin",
            "browser_env": "/opt/product-factory-qa/qa-browser.env",
        }
        self.config.write_text(json.dumps(self.original))
        self.config.chmod(0o600)
        self.host.CONFIG = self.config
        self.host.PROC = self.target / "proc"
        boot = self.host.PROC / "sys/kernel/random/boot_id"
        boot.parent.mkdir(parents=True)
        boot.write_text(BOOT)
        self.fields = (
            "LoadState=loaded\nActiveState=inactive\nSubState=dead\n"
            "MainPID=0\nControlPID=0\nJob=0\nUser=factory-qa"
        )
        self.sentinels = {}
        for name in ("attempted", "cache", "evidence", "credentials"):
            path = self.target / name
            path.write_bytes(b"preserve")
            self.sentinels[path] = path.read_bytes()
        self.calls = []
        self.drift = None
        self.spawn_after_probe = False
        self.pending = False
        self.argv = [
            "--user", "factory-qa", "--factory-root", str(self.target),
            "--workspace-root", str(self.workspace), "--from", str(self.old),
        ]

    def spawn(self):
        process = self.host.PROC / "123"
        process.mkdir()
        (process / "status").write_text("Uid:\t" + "\t".join([str(os.getuid())] * 4))
        (process / "cgroup").write_text("0::/system.slice/product-factory-qa.service")

    def run_worker(self, command, **kwargs):
        self.calls.append(command)
        if command[-1] == "--version":
            name = Path(command[0]).name
            return "wrong" if self.drift == name else {
                "node": "v22.21.1", "codex": "codex-cli 0.159.2",
                "gh": "gh version 2.91.0 (test)", "pnpm": "11.0.0",
            }[name]
        result = subprocess.run(
            [shutil.which("node"), *command[1:]], cwd=kwargs["cwd"],
            env={"PATH": os.environ["PATH"]}, check=True, capture_output=True,
            text=True, timeout=20,
        )
        if self.spawn_after_probe:
            self.spawn()
        return result.stdout.strip()

    def cli(self):
        before = self.config.read_bytes()
        runner = types.SimpleNamespace(
            require_complete_installation=mock.Mock(
                side_effect=ValueError("pending") if self.pending else None),
            runtime_tools=mock.Mock(),
            env_data=mock.Mock(return_value={
                "PLAYWRIGHT_MCP_BROWSER": "chromium",
                "PLAYWRIGHT_MCP_HEADLESS": "true",
                "PLAYWRIGHT_MCP_SANDBOX": "true",
                "PLAYWRIGHT_BROWSERS_PATH": str(self.base / ".cache/ms-playwright"),
                "PLAYWRIGHT_MCP_EXECUTABLE_PATH": str(self.chromium),
            }),
            BROWSER_KEYS={
                "PLAYWRIGHT_MCP_BROWSER", "PLAYWRIGHT_MCP_HEADLESS",
                "PLAYWRIGHT_MCP_SANDBOX", "PLAYWRIGHT_BROWSERS_PATH",
                "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
            },
        )
        identity = types.SimpleNamespace(
            pw_uid=os.getuid(), pw_gid=os.getgid(), pw_dir=str(self.base),
        )
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(self.helper, "load_host", return_value=self.host),
            mock.patch.object(self.helper, "load_runner", return_value=runner),
            mock.patch.object(self.helper.os, "geteuid", return_value=0),
            mock.patch.object(self.helper.pwd, "getpwnam", return_value=identity),
            mock.patch.object(self.helper, "as_worker", side_effect=self.run_worker),
            mock.patch.object(self.host, "systemctl", return_value=self.fields),
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err),
        ):
            status = self.helper.main(self.argv)
        self.assertEqual(self.config.read_bytes(), before)
        for path, content in self.sentinels.items():
            self.assertEqual(path.read_bytes(), content)
        return status, out.getvalue(), err.getvalue()

    def assert_refused(self):
        status, out, err = self.cli()
        self.assertEqual(status, 1, (out, err))
        self.assertFalse((self.target / "node_modules").is_symlink())
        self.assertIn("error", json.loads(err))

    def test_real_native_dependencies_reused_and_retry_safe(self):
        for _ in range(2):
            status, out, err = self.cli()
            self.assertEqual(status, 0, err)
            receipt = json.loads(out)
            self.assertEqual(receipt["mode"], "code-only")
            self.assertFalse(receipt["serviceChanged"])
            self.assertFalse(receipt["downloads"])
            self.assertEqual((self.target / "node_modules").resolve(), self.dependencies)
        self.assertEqual({Path(c[0]).name for c in self.calls},
                         {"node", "codex", "gh", "pnpm"})

    def test_changed_contract_requires_full_preparation(self):
        for name in CONTRACT:
            with self.subTest(name=name):
                path = self.target / name
                original = path.read_bytes()
                path.write_bytes(original + b"\nchanged")
                self.assert_refused()
                path.write_bytes(original)
        self.assertEqual(self.calls, [])

    def test_selected_release_identity_and_workspace_must_match(self):
        for key in ("factory_root", "uid", "workspace_root"):
            with self.subTest(key=key):
                config = {**self.original, key: 123 if key == "uid" else "/wrong"}
                self.config.write_text(json.dumps(config))
                self.assert_refused()
        self.assertEqual(self.calls, [])

    def test_active_unit_and_descendants_refuse(self):
        self.fields = self.fields.replace("ActiveState=inactive", "ActiveState=active")
        self.assert_refused()
        self.fields = self.fields.replace("ActiveState=active", "ActiveState=inactive")
        self.spawn()
        self.assert_refused()
        self.assertEqual(self.calls, [])

    def test_tool_drift_refuses(self):
        for name in ("node", "codex", "gh", "pnpm"):
            with self.subTest(name=name):
                self.drift = name
                self.assert_refused()

    def test_occupied_destination_is_never_overwritten(self):
        path = self.target / "node_modules"
        path.mkdir()
        self.assert_refused()
        self.assertTrue(path.is_dir())
        path.rmdir()
        path.write_text("foreign")
        self.assert_refused()
        self.assertEqual(path.read_text(), "foreign")

    def test_unsafe_release_path_refuses(self):
        self.target.chmod(0o777)
        try:
            self.assert_refused()
        finally:
            self.target.chmod(0o700)
        self.assertEqual(self.calls, [])

    def test_broken_native_abi_rolls_back_only_new_link(self):
        addons = list((self.dependencies / "better-sqlite3").rglob("*.node"))
        for addon in addons:
            addon.rename(addon.with_suffix(".saved"))
        try:
            self.assert_refused()
            self.assertTrue(all(addon.with_suffix(".saved").exists() for addon in addons))
        finally:
            for addon in addons:
                addon.with_suffix(".saved").rename(addon)

    def test_activity_during_probe_rolls_back_new_link(self):
        self.spawn_after_probe = True
        self.assert_refused()

    def test_missing_browser_refuses_and_preserves_selected_release(self):
        self.chromium.unlink()
        self.assert_refused()

    def test_partial_service_installation_refuses(self):
        self.pending = True
        self.assert_refused()
        self.assertEqual(self.calls, [])

    def test_dependency_owner_survives_consecutive_code_only_releases(self):
        status, _, err = self.cli()
        self.assertEqual(status, 0, err)
        first = self.target
        next_release = self.base / "next"
        next_release.mkdir()
        self.addCleanup(shutil.rmtree, next_release)
        for name in CONTRACT:
            (next_release / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, next_release / name)
        source = next_release / "src/worker/reusable-worker-main.ts"
        source.parent.mkdir(parents=True)
        source.write_text("// next release\n")
        self.config.write_text(json.dumps({**self.original, "factory_root": str(first)}))
        self.argv = [
            "--user", "factory-qa", "--factory-root", str(next_release),
            "--workspace-root", str(self.workspace), "--from", str(first),
        ]
        status, out, err = self.cli()
        self.assertEqual(status, 0, err)
        self.assertEqual(json.loads(out)["dependenciesFrom"], str(self.old))
        self.assertEqual(os.readlink(next_release / "node_modules"), str(self.dependencies))


class PreparationInterfaceTests(unittest.TestCase):
    def test_public_help_exposes_explicit_code_only_mode(self):
        result = subprocess.run(
            ["bash", str(ROOT / "tools/prepare-qa-worker.sh"), "--help"],
            capture_output=True, text=True, check=True,
        )
        self.assertIn("--code-only-from", result.stdout)

    def test_empty_code_only_baseline_is_an_argument_error_not_full_preparation(self):
        result = subprocess.run(
            ["bash", str(ROOT / "tools/prepare-qa-worker.sh"), "--code-only-from", ""],
            capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("code-only baseline", result.stderr)

    def test_full_repair_cannot_modify_shared_code_only_dependencies(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tools") as directory:
            release = Path(directory)
            (release / "node_modules").symlink_to(ROOT / "node_modules")
            result = subprocess.run(
                ["bash", str(ROOT / "tools/prepare-qa-worker.sh"),
                 "--user", "factory-qa", "--factory-root", str(release),
                 "--workspace-root", str(release / "workspace")],
                capture_output=True, text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("shared node_modules", result.stderr)
            self.assertTrue((release / "node_modules").is_symlink())


if __name__ == "__main__":
    unittest.main()
