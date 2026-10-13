"""CLI contract tests using real temporary files, never live host services.

Failure inventory: foreign boot/config/UID, active unit/PID/job, worker process
or unreadable proc, missing fence, symlink/insecure paths, disable/write/rename
failure, post-disable process race, backup collision, interrupted retry.
"""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

BOOT = "11111111-1111-4111-8111-111111111111"
CID = "75d2f611-b0c1-4356-9fb6-acf517db7ef6"
spec = importlib.util.spec_from_file_location(
    "native_host", Path(__file__).with_name("native-host.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


class NativeHostTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).parent.resolve())
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "agent-runs"
        self.cache = self.root / "qa-sessions" / CID
        self.cache.mkdir(parents=True)
        (self.cache / "cache.json").write_text('{"ready":false}')
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir()
        (self.artifacts / "evidence").write_text("preserve")
        self.config = self.base / "service.json"
        self.config.write_text(json.dumps({
            "worker_id": "slot-1", "agent_run_root": str(self.root),
            "user": "factory-qa", "uid": 1001, "gid": 1001,
            "home": str(self.base / "home"),
            "factory_root": str(self.base / "checkout"),
            "workspace_root": str(self.base / "workspace"),
            "artifact_root": str(self.artifacts),
            "private_root": str(self.base / "private"),
        }))
        self.fence = self.base / "attempted"
        self.fence_text = BOOT + "\n"
        self.fence.write_text(self.fence_text)
        self.fence.chmod(0o600)
        self.proc = self.base / "proc"
        (self.proc / "sys/kernel/random").mkdir(parents=True)
        (self.proc / "sys/kernel/random/boot_id").write_text(BOOT)
        self.backups = self.base / "recovery"
        self.argv = ["--worker-id", "slot-1", "--boot-id", BOOT,
                     "--conversation-id", CID, "--agent-run-root", str(self.root)]
        self.calls = []
        self.state = {"LoadState": "loaded", "ActiveState": "failed",
                      "SubState": "failed", "MainPID": "0", "ControlPID": "0",
                      "Job": "", "User": "factory-qa"}
        self.disabled = False
        self.disable_effect = None
        for p in [
            patch.object(host, "CONFIG", self.config),
            patch.object(host, "FENCE", self.fence),
            patch.object(host, "PROC", self.proc),
            patch.object(host, "BACKUPS", self.backups),
            patch.object(host, "ROOT_UID", os.getuid()),
            patch.object(host.os, "geteuid", return_value=0),
            patch.object(host.pwd, "getpwnam",
                         return_value=type("User", (), {
                             "pw_uid": 1001, "pw_gid": 1001})()),
            patch.object(host.subprocess, "run", side_effect=self.systemctl),
        ]:
            p.start()
            self.addCleanup(p.stop)

    def systemctl(self, args, **kwargs):
        self.calls.append(args[1])
        if args[1] == "show":
            text = "\n".join(f"{k}={v}" for k, v in self.state.items())
        elif args[1] == "disable":
            self.disabled = True
            if self.disable_effect:
                self.disable_effect()
            text = ""
        elif args[1] == "is-enabled":
            text = "disabled" if self.disabled else "enabled"
        else:
            raise AssertionError(args)
        return host.subprocess.CompletedProcess(args, 0, text, "")

    def cli(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = host.main(self.argv)
        return code, out.getvalue(), err.getvalue()

    def refused(self):
        code, out, err = self.cli()
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")
        self.assertRegex(err, r'^\{"error": "[a-z-]+"\}\n$')
        self.assertTrue(self.cache.is_dir())
        self.assertEqual(self.fence.read_text(), self.fence_text)

    def process(self):
        p = self.proc / "42"
        p.mkdir()
        (p / "status").write_text("Name:\tprivate\nUid:\t1001\t1001\t1001\t1001\n")
        (p / "cgroup").write_text("0::/user.slice\n")
        (p / "cmdline").write_text("PRIVATE MUST NOT READ")

    def test_receipt_repeat_and_evidence_preservation(self):
        code, out, err = self.cli()
        self.assertEqual((code, err), (0, ""))
        receipt = json.loads(out)
        self.assertEqual(receipt, {
            "workerId": "slot-1", "bootId": BOOT, "conversationId": CID,
            "agentRunRoot": str(self.root), "hostIdle": True,
            "unitDisabled": True, "cacheQuarantined": True,
            "attemptedFencePreserved": True,
            "backupPath": str(self.backups / CID / BOOT / "cache"),
        })
        backup = Path(receipt["backupPath"])
        self.assertEqual((backup / "cache.json").read_text(), '{"ready":false}')
        self.assertEqual(backup.stat().st_uid, os.getuid())
        self.assertFalse(self.cache.exists())
        self.assertEqual((self.artifacts / "evidence").read_text(), "preserve")
        self.assertEqual(self.fence.read_text(), self.fence_text)
        self.assertEqual(self.backups.stat().st_mode & 0o777, 0o700)
        self.assertEqual(self.cli(), (0, out, ""))

    def test_configured_worker_user_can_be_recovered(self):
        config = json.loads(self.config.read_text())
        config["user"] = "factory"
        self.config.write_text(json.dumps(config))
        self.state["User"] = "factory"
        code, out, err = self.cli()
        self.assertEqual((code, err), (0, ""))
        self.assertTrue(json.loads(out)["hostIdle"])

    def test_admission_failures_never_disable(self):
        cases = {
            "boot": "boot-mismatch", "config": "config", "uid": "config",
            "gid": "config", "active": "host-active", "pid": "host-active",
            "control": "host-active", "job": "host-active",
            "process": "host-active", "cgroup": "host-active",
            "proc-unknown": "host-unknown", "no-fence": "host-unknown",
            "symlink": "unsafe-path", "permissions": "permissions",
            "traversal": "unsafe-path", "root-mismatch": "config",
            "unit-unknown": "unit-unknown", "insecure-parent": "permissions",
            "protected-backup": "unsafe-path", "foreign-fence": "fence-mismatch",
            "insecure-fence": "permissions",
        }
        for case, category in cases.items():
            with self.subTest(case=case):
                f = NativeHostTest()
                f.setUp()
                try:
                    if case == "boot":
                        f.argv[3] = "22222222-2222-4222-8222-222222222222"
                    elif case in ("config", "uid", "gid"):
                        cfg = json.loads(f.config.read_text())
                        cfg["worker_id" if case == "config" else case] = (
                            "slot-2" if case == "config" else 1002)
                        f.config.write_text(json.dumps(cfg))
                    elif case in ("active", "pid", "control", "job"):
                        key = {"active": "ActiveState", "pid": "MainPID",
                               "control": "ControlPID", "job": "Job"}[case]
                        f.state[key] = "active" if case == "active" else "9"
                    elif case == "process":
                        f.process()
                    elif case == "cgroup":
                        f.process()
                        (f.proc / "42/status").write_text("Uid:\t0\t0\t0\t0\n")
                        (f.proc / "42/cgroup").write_text(
                            "0::/system.slice/product-factory-qa.service\n")
                    elif case == "proc-unknown":
                        (f.proc / "42").mkdir()
                    elif case == "traversal":
                        f.argv[-1] = str(f.root) + "/../agent-runs"
                    elif case == "root-mismatch":
                        f.argv[-1] = str(f.base)
                    elif case == "unit-unknown":
                        f.state["LoadState"] = "not-found"
                    elif case == "insecure-parent":
                        f.base.chmod(0o777)
                    elif case == "protected-backup":
                        cfg = json.loads(f.config.read_text())
                        cfg["workspace_root"] = str(f.backups)
                        f.config.write_text(json.dumps(cfg))
                    elif case == "no-fence":
                        f.fence.unlink()
                    elif case == "foreign-fence":
                        f.fence.write_text("22222222-2222-4222-8222-222222222222\n")
                    elif case == "insecure-fence":
                        f.fence.chmod(0o644)
                    elif case == "symlink":
                        f.cache.rename(f.base / "elsewhere")
                        f.cache.symlink_to(f.base / "elsewhere")
                    elif case == "permissions":
                        f.config.chmod(0o666)
                    code, out, err = f.cli()
                    self.assertNotEqual(code, 0)
                    self.assertEqual(out, "")
                    self.assertEqual(err, json.dumps({"error": category}) + "\n")
                    self.assertNotIn("disable", f.calls)
                finally:
                    f.doCleanups()

    def test_process_appearing_after_disable_prevents_rename(self):
        self.disable_effect = self.process
        self.refused()
        self.assertTrue(self.disabled)

    def test_backup_collision_refused_before_disable(self):
        target = self.backups / CID / BOOT
        target.mkdir(parents=True, mode=0o700)
        self.backups.chmod(0o700)
        (self.backups / CID).chmod(0o700)
        (target / "metadata.json").write_text('{"bootId":"foreign"}')
        (target / "metadata.json").chmod(0o600)
        self.refused()
        self.assertNotIn("disable", self.calls)

    def test_interrupted_rename_resumes(self):
        with patch.object(host.os, "rename", side_effect=OSError("private")):
            self.refused()
        self.assertEqual(self.cli()[0], 0)
        self.assertFalse(self.cache.exists())

    def test_existing_backup_repeat_cannot_skip_failed_durability_barrier(self):
        self.assertEqual(self.cli()[0], 0)
        with patch.object(host.os, "fsync", side_effect=OSError("interrupted")):
            code, out, err = self.cli()
        self.assertEqual((code, out, err),
                         (1, "", '{"error": "host-unknown"}\n'))

    def test_disable_failure_preserves_cache(self):
        def fail():
            raise OSError("private")
        self.disable_effect = fail
        self.refused()

    def test_metadata_write_failure_preserves_cache(self):
        real_open = os.open
        def fail_metadata(path, *args, **kwargs):
            if Path(path).name == "metadata.json":
                raise OSError("private")
            return real_open(path, *args, **kwargs)
        with patch.object(host.os, "open", side_effect=fail_metadata):
            self.refused()
        self.assertIn("disable", self.calls)
        self.assertEqual(self.cli()[0], 0)

    def test_interruption_retry_reestablishes_complete_durability(self):
        # Real filesystem transitions, with only the failing syscall boundary
        # injected. Retry must preserve evidence and execute real barriers.
        phases = ("metadata-open", "metadata-write", "metadata-fsync",
                  "prepared-sync", "published", "cache-renamed",
                  "target-sync", "sessions-sync", "namespace-parent-sync")
        for phase in phases:
            with self.subTest(phase=phase):
                f = NativeHostTest()
                f.setUp()
                try:
                    target = f.backups / CID / BOOT
                    backup = target / "cache"
                    original = f.cache.stat()
                    real_open, real_dump = os.open, json.dump
                    real_fsync, real_sync = os.fsync, host.sync_directory
                    real_rename = os.rename
                    fired = []

                    def interrupt():
                        fired.append(phase)
                        raise OSError("interrupted")

                    def open_file(path, *args, **kwargs):
                        if phase == "metadata-open" and Path(path).name == "metadata.json":
                            interrupt()
                        return real_open(path, *args, **kwargs)

                    def dump(value, stream, **kwargs):
                        if phase == "metadata-write":
                            stream.write('{"partial":')
                            stream.flush()
                            interrupt()
                        return real_dump(value, stream, **kwargs)

                    def fsync(fd):
                        if phase == "metadata-fsync" and not host.stat.S_ISDIR(os.fstat(fd).st_mode):
                            interrupt()
                        return real_fsync(fd)

                    def rename(source, destination):
                        real_rename(source, destination)
                        if ((phase == "published" and Path(destination) == target)
                                or (phase == "cache-renamed" and Path(destination) == backup)):
                            interrupt()

                    def sync(path):
                        if ((phase == "prepared-sync" and (path / "metadata.json").exists()
                             and path != target)
                                or (phase == "target-sync" and path == target and backup.exists())
                                or (phase == "sessions-sync" and path == f.cache.parent)
                                or (phase == "namespace-parent-sync" and path == f.backups.parent)):
                            interrupt()
                        return real_sync(path)

                    with patch.object(host.os, "open", side_effect=open_file), \
                            patch.object(host.json, "dump", side_effect=dump), \
                            patch.object(host.os, "fsync", side_effect=fsync), \
                            patch.object(host.os, "rename", side_effect=rename), \
                            patch.object(host, "sync_directory", side_effect=sync):
                        code, out, err = f.cli()
                    self.assertTrue(fired, "fault boundary was not reached")
                    self.assertEqual((code, out, err),
                                     (1, "", '{"error": "host-unknown"}\n'))
                    if phase in ("metadata-open", "metadata-write", "metadata-fsync", "prepared-sync"):
                        self.assertFalse(target.exists(), "partial metadata became public")
                    for attempt in range(2):
                        synced = []
                        file_inodes = []

                        def record_sync(path):
                            synced.append(path)
                            return real_sync(path)

                        def record_fsync(fd):
                            s = os.fstat(fd)
                            if host.stat.S_ISREG(s.st_mode):
                                file_inodes.append(s.st_ino)
                            return real_fsync(fd)

                        with patch.object(host, "sync_directory", side_effect=record_sync), \
                                patch.object(host.os, "fsync", side_effect=record_fsync):
                            code, out, err = f.cli()
                        self.assertEqual((code, err), (0, ""))
                        self.assertEqual(json.loads(out)["backupPath"], str(backup))
                        self.assertIn((target / "metadata.json").stat().st_ino, file_inodes)
                        self.assertTrue({target, target.parent, f.backups,
                                         f.backups.parent, f.cache.parent} <= set(synced))
                        self.assertEqual(backup.stat().st_ino, original.st_ino)
                        self.assertEqual(backup.stat().st_dev, original.st_dev)
                        self.assertEqual((backup / "cache.json").read_text(), '{"ready":false}')
                        self.assertFalse(f.cache.exists())
                        self.assertEqual(f.fence.read_text(), f.fence_text)
                        self.assertEqual((f.artifacts / "evidence").read_text(), "preserve")
                finally:
                    f.doCleanups()

    def test_malformed_config_never_leaks_traceback(self):
        for value in ("null", "[]", "{broken", '{"uid":true}'):
            with self.subTest(value=value):
                self.config.write_text(value)
                self.refused()
                self.assertNotIn("disable", self.calls)

    def test_argument_errors_are_sanitized(self):
        self.argv = ["--worker-id", "private-invalid", "--bad-private-value"]
        code, out, err = self.cli()
        self.assertEqual((code, out, err),
                         (1, "", '{"error": "arguments"}\n'))

    def test_backup_symlink_refused_before_disable(self):
        self.backups.symlink_to(self.artifacts)
        self.refused()
        self.assertNotIn("disable", self.calls)

    def test_existing_backup_not_overwritten_and_boot_pinned(self):
        self.assertEqual(self.cli()[0], 0)
        old = self.backups / CID / BOOT / "cache"
        old_inode = old.stat().st_ino
        self.cache.mkdir()
        (self.cache / "new").write_text("do not overwrite")
        self.assertNotEqual(self.cli()[0], 0)
        self.assertTrue((self.cache / "new").exists())
        self.cache.joinpath("new").unlink()
        self.cache.rmdir()
        other = "22222222-2222-4222-8222-222222222222"
        self.argv[3] = other
        (self.proc / "sys/kernel/random/boot_id").write_text(other)
        self.fence.write_text(other + "\n")
        self.cache.mkdir()
        (self.cache / "new").write_text("new boot evidence")
        code, out, err = self.cli()
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(out)["backupPath"],
                         str(self.backups / CID / other / "cache"))
        self.assertEqual(old.stat().st_ino, old_inode)
        self.assertEqual((old / "cache.json").read_text(), '{"ready":false}')
        self.assertEqual((self.backups / CID / other / "cache/new").read_text(),
                         "new boot evidence")

    def test_unknown_existing_namespace_is_not_repaired(self):
        target = self.backups / CID / BOOT
        target.mkdir(parents=True, mode=0o700)
        self.backups.chmod(0o700)
        (self.backups / CID).chmod(0o700)
        foreign = target / "foreign"
        foreign.write_text("do not touch")
        self.assertNotEqual(self.cli()[0], 0)
        self.assertNotIn("disable", self.calls)
        self.assertEqual(foreign.read_text(), "do not touch")
        self.assertTrue(self.cache.exists())

    def test_valid_metadata_does_not_authorize_unknown_entries(self):
        self.assertEqual(self.cli()[0], 0)
        target = self.backups / CID / BOOT
        foreign = target / "foreign"
        foreign.write_text("do not touch")
        self.calls.clear()
        self.assertNotEqual(self.cli()[0], 0)
        self.assertNotIn("disable", self.calls)
        self.assertEqual(foreign.read_text(), "do not touch")

    def test_foreign_conversation_namespace_refused(self):
        conversation = self.backups / CID
        conversation.mkdir(parents=True, mode=0o700)
        self.backups.chmod(0o700)
        foreign = conversation / "cache"
        foreign.mkdir()
        self.refused()
        self.assertNotIn("disable", self.calls)
        self.assertTrue(foreign.is_dir())


if __name__ == "__main__":
    unittest.main()
