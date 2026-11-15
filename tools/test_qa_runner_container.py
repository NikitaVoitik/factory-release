"""Per-boot QA runner container failure inventory, written before implementation.

Image and launch:
- A tag, short ID or different image is run instead of the installed image ID,
  or Docker pulls something at run time.
- A missing or non-linux/amd64 image still boots.
- A runner container left by an earlier boot survives into this boot.
- Launch runs without this boot's sync, boot fence or runtime environment, or
  starts before the private app socket exists (the bind mount would fail or be stale).
- Teardown fails when the runner is already gone, or leaves one behind.
Isolation:
- The container gets the Docker socket, extra capabilities, privilege escalation,
  root, an unconfined seccomp profile, or persisted Docker logs.
- The root runtime.env, private QA app envs, deployment metadata, recovery
  backups or the host home are mounted.
- A credential, configuration or state mount is writable when it is only read.
- A runtime root appears at a different path inside the container, so the app
  helper, recovery and the agent disagree about files.
- The app helper's owner-PID watchdog sees container-namespace PIDs.
- The seccomp profile allows more than the namespace syscalls that Codex's bwrap
  and Chromium's sandbox need (for example bpf, keyctl or perf_event_open), or an
  edited profile is installed or used instead of the reviewed one.
Boot reset:
- It follows a symlink planted in a workspace and deletes files outside it.
- It wipes a directory that is not the installed scratch root (missing marker,
  symlinked, worker-owned or worker-writable root, unexpected entries).
- It leaves files from the previous boot, or recreates roots with the wrong
  owner or mode.
- It runs while the app helper is still recovering a crashed run, or accepts a
  helper socket with the wrong owner or mode.
- A tree nested deeper than Python's recursion limit makes every later boot fail.
- The app helper's later .env bind mounts never reach the runner.
In-container run:
- Container mode runs natively on the host, or skips/ignores the image's browser settings.
Installation:
- The unit runs Docker as the worker, lacks the Docker dependency, or never
  removes the container on stop. Native mode rendering changes.
- Container roots are not derived from the scratch root.
- The scratch root overlaps /etc, the runtime prefix, recovery state or the worker
  home, or a nonempty unmarked directory is adopted.
- The worker identity has Docker socket access.
Self-check: a failed or missing receipt is accepted, or a stale check container
blocks the next one.

Pure cases run anywhere. Filesystem and lifecycle cases need root on Linux:
  sudo python3 -B -m unittest discover -s tools -p test_qa_runner_container.py
Only Docker and the credential download are simulated.
"""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import re
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
IMAGE = "sha256:" + "a" * 64
CONFIG_PATH = "/etc/product-factory-qa/service.json"


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def runner_module():
    return load(ROOT / "tools/run-qa-worker.py", "qa_worker_runner_under_test")


def installer_module():
    return load(ROOT / "tools/install-qa-worker-service.py", "qa_worker_installer_under_test")


def container_config(runner, scratch="/var/lib/product-factory-qa/scratch", uid=1001, gid=1001):
    config = {
        "user": "factory-qa", "uid": uid, "gid": gid,
        "worker_id": "slot-1", "region": "us-east-2", "account_id": "123456789012",
        "runner_image": IMAGE,
        "seccomp_profile": "/etc/product-factory-qa/qa-runner-seccomp.json",
        "scratch_root": scratch,
        "private_root": "/etc/factory-private/qa",
        "runtime_env": "/etc/factory-private/qa/runtime.env",
        "codex_dir": "/etc/factory-private/qa/codex",
        "github_dir": "/etc/factory-private/qa/github",
        "tls_dir": "/etc/factory/tls", "ca": "/etc/factory/tls/ca.cert.pem",
        "state": "/run/product-factory-qa",
        "qa_app_runtime": True,
        "factory_root": runner.CONTAINER_FACTORY_ROOT,
        "tool_bin": runner.CONTAINER_TOOL_BIN,
        "browser_env": runner.CONTAINER_BROWSER_ENV,
    }
    for key, name in runner.SCRATCH_LAYOUT.items():
        config[key] = scratch + "/" + name
    return config


def mounts(argv, propagation=None):
    """Map each bind target to (source, readonly); refuse unparsed volume syntax."""
    result = {}
    propagation = {} if propagation is None else propagation
    for index, item in enumerate(argv):
        if item in ("-v", "--volume") or item.startswith(("-v=", "--volume=")):
            raise AssertionError("runner must use explicit --mount syntax")
        if item == "--mount":
            fields = argv[index + 1].split(",")
            options = dict(field.split("=", 1) for field in fields if "=" in field)
            assert options.pop("type") == "bind", argv[index + 1]
            readonly = "readonly" in fields
            if "bind-propagation" in options:
                propagation[options["target"]] = options.pop("bind-propagation")
            assert set(options) == {"source", "target"}, argv[index + 1]
            result[options["target"]] = (options["source"], readonly)
    return result


def option_values(argv, name):
    return [argv[index + 1] for index, item in enumerate(argv) if item == name]


class DockerCommandTests(unittest.TestCase):
    def setUp(self):
        self.runner = runner_module()
        self.config = container_config(self.runner)

    def command(self, **changes):
        config = {**self.config, **changes}
        return self.runner.runner_docker_command(
            config, CONFIG_PATH, ["/usr/bin/python3", "-I", "runner", "run"])

    def test_runs_the_installed_image_id_without_pulling(self):
        argv = self.command()
        self.assertEqual(argv[:2], [self.runner.DOCKER, "run"])
        self.assertIn("--rm", argv)
        self.assertEqual(option_values(argv, "--pull"), ["never"])
        self.assertEqual(argv[argv.index(IMAGE) + 1:], ["/usr/bin/python3", "-I", "runner", "run"])
        self.assertEqual(option_values(argv, "--name"), [self.runner.RUNNER_CONTAINER])

    def test_confines_identity_capabilities_and_syscalls(self):
        argv = self.command()
        self.assertEqual(option_values(argv, "--user"), ["1001:1001"])
        self.assertEqual(option_values(argv, "--cap-drop"), ["ALL"])
        self.assertNotIn("--cap-add", argv)
        self.assertNotIn("--privileged", argv)
        self.assertEqual(sorted(option_values(argv, "--security-opt")), sorted([
            "no-new-privileges",
            "seccomp=/etc/product-factory-qa/qa-runner-seccomp.json",
            # AL2023 has no AppArmor; Ubuntu's docker-default denies bwrap's mounts.
            "apparmor=unconfined",
        ]))
        self.assertEqual(option_values(argv, "--log-driver"), ["none"])
        self.assertEqual(option_values(argv, "--ulimit"), ["core=0"])
        self.assertIn(f"{self.runner.CONTAINER_MARKER_ENV}=1", option_values(argv, "--env"))

    def test_shares_only_the_host_namespaces_the_native_contract_needs(self):
        argv = self.command()
        # IMDSv2 hop limit 1, loopback app ports and the private coordinator name.
        self.assertEqual(option_values(argv, "--network"), ["host"])
        # The root app helper watches the agent's PID in host /proc.
        self.assertEqual(option_values(argv, "--pid"), ["host"])
        self.assertNotIn("--ipc", argv)
        self.assertNotIn("--userns", argv)
        self.assertNotIn("--init", argv)
        self.assertEqual(option_values(argv, "--shm-size"), ["2g"])

    def test_mounts_exactly_the_runtime_inputs_at_their_host_paths(self):
        scratch = self.config["scratch_root"]
        self.assertEqual(mounts(self.command()), {
            CONFIG_PATH: (CONFIG_PATH, True),
            "/opt/product-factory-qa/service": ("/opt/product-factory-qa/service", True),
            "/run/product-factory-qa": ("/run/product-factory-qa", True),
            "/etc/factory/tls": ("/etc/factory/tls", True),
            "/etc/factory-private/qa/codex": ("/etc/factory-private/qa/codex", False),
            "/etc/factory-private/qa/github": ("/etc/factory-private/qa/github", False),
            "/etc/factory-private/qa/playwright-secrets.env":
                ("/etc/factory-private/qa/playwright-secrets.env", True),
            "/run/product-factory-qa-apps.sock": ("/run/product-factory-qa-apps.sock", False),
            scratch + "/home": (scratch + "/home", False),
            scratch + "/workspaces": (scratch + "/workspaces", False),
            scratch + "/artifacts": (scratch + "/artifacts", False),
            scratch + "/runs": (scratch + "/runs", False),
        })

    def test_workspaces_receive_the_app_helpers_later_env_mounts(self):
        propagation = {}
        mounts(self.command(), propagation)
        self.assertEqual(propagation, {self.config["workspace_root"]: "rslave"})

    def test_never_mounts_docker_root_envs_or_recovery_state(self):
        argv = " ".join(self.command())
        for forbidden in ("docker.sock", "/var/run/docker", "/etc/factory-private/qa-env",
                          "/etc/factory-private/qa/runtime.env", "deployment-metadata",
                          "/var/lib/product-factory-qa/recovery", "/var/lib/product-factory-qa-apps",
                          "/home/", "/root"):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, argv)

    def test_omits_the_app_socket_without_the_app_runtime(self):
        self.assertNotIn("/run/product-factory-qa-apps.sock",
                         mounts(self.command(qa_app_runtime=False)))

    def test_self_check_uses_the_same_confinement_without_private_mounts(self):
        argv = self.runner.runner_docker_command(
            self.config, CONFIG_PATH, ["/usr/local/bin/node", "check"], check=True)
        self.assertEqual(mounts(argv), {})
        self.assertEqual(option_values(argv, "--name"), [self.runner.CHECK_CONTAINER])
        production = self.command()
        for option in ("--user", "--cap-drop", "--security-opt", "--network", "--pid",
                       "--shm-size", "--pull", "--log-driver", "--ulimit"):
            with self.subTest(option=option):
                self.assertEqual(option_values(argv, option), option_values(production, option))

    def test_refuses_unpinned_images_identities_and_unsafe_paths(self):
        for changes in ({"runner_image": "factory-coordinator:abc"},
                        {"runner_image": "sha256:abc"},
                        {"runner_image": "sha256:" + "A" * 64},
                        {"uid": 0}, {"gid": 0}, {"uid": "1001"},
                        {"codex_dir": "/etc/factory-private/qa/codex,readonly=false"},
                        {"tls_dir": "relative/tls"},
                        {"workspace_root": "/var/lib/product-factory-qa/scratch/../escape"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.command(**changes)

    def test_container_mode_is_selected_only_by_an_installed_image(self):
        self.assertTrue(self.runner.container_mode(self.config))
        native = dict(self.config)
        native.pop("runner_image")
        self.assertFalse(self.runner.container_mode(native))


class SeccompProfileTests(unittest.TestCase):
    NAMESPACE = {"chroot", "clone", "mount", "pivot_root", "umount2", "unshare"}

    def setUp(self):
        self.profile = json.loads((ROOT / "tools/qa-runner-seccomp.json").read_text())
        self.generator = load(ROOT / "tools/qa-runner-seccomp.py", "qa_runner_seccomp")

    def unconditional(self):
        allowed = set()
        for rule in self.profile["syscalls"]:
            if rule["action"] == "SCMP_ACT_ALLOW" and not ({"args", "includes", "excludes"} & set(rule)):
                allowed |= set(rule["names"])
        return allowed

    def test_denies_by_default(self):
        self.assertEqual(self.profile["defaultAction"], "SCMP_ACT_ERRNO")

    def test_allows_the_sandbox_namespace_syscalls_unconditionally(self):
        self.assertLessEqual(self.NAMESPACE, self.unconditional())

    def test_keeps_other_privileged_syscalls_behind_dropped_capabilities(self):
        for name in ("bpf", "perf_event_open", "keyctl", "add_key", "request_key",
                     "kexec_load", "kexec_file_load", "init_module", "finit_module",
                     "delete_module", "open_by_handle_at", "setns", "fanotify_init",
                     "lookup_dcookie", "quotactl", "syslog", "reboot", "swapon",
                     "sethostname", "fsopen", "fsmount", "move_mount", "open_tree"):
            with self.subTest(name=name):
                self.assertNotIn(name, self.unconditional())

    def test_runner_pins_the_reviewed_profile(self):
        digest = hashlib.sha256((ROOT / "tools/qa-runner-seccomp.json").read_bytes()).hexdigest()
        self.assertEqual(runner_module().SECCOMP_SHA256, digest)

    def test_generator_moves_only_namespace_syscalls_out_of_gated_rules(self):
        source = {
            "defaultAction": "SCMP_ACT_ERRNO",
            "syscalls": [
                {"names": ["read", "write"], "action": "SCMP_ACT_ALLOW"},
                {"names": ["bpf", "clone", "mount", "unshare"], "action": "SCMP_ACT_ALLOW",
                 "includes": {"caps": ["CAP_SYS_ADMIN"]}},
                {"names": ["clone"], "action": "SCMP_ACT_ALLOW",
                 "args": [{"index": 0, "value": 2114060288, "op": "SCMP_CMP_MASKED_EQ"}]},
                {"names": ["chroot"], "action": "SCMP_ACT_ALLOW",
                 "includes": {"caps": ["CAP_SYS_CHROOT"]}},
            ],
        }
        derived = self.generator.derive(source)
        self.assertEqual(derived["syscalls"][:2], [
            {"names": ["read", "write"], "action": "SCMP_ACT_ALLOW"},
            {"names": ["bpf"], "action": "SCMP_ACT_ALLOW", "includes": {"caps": ["CAP_SYS_ADMIN"]}},
        ])
        self.assertEqual(len(derived["syscalls"]), 3)
        self.assertEqual(set(derived["syscalls"][-1]["names"]), self.NAMESPACE)
        self.assertEqual(derived["syscalls"][-1]["action"], "SCMP_ACT_ALLOW")


class InstallerRenderingTests(unittest.TestCase):
    def setUp(self):
        self.installer = installer_module()
        self.template = (ROOT / "tools/qa-worker.service").read_text()

    def render(self, container):
        return self.installer.render_unit(
            self.template, user="factory-qa", group="factory-qa",
            runner="/opt/product-factory-qa/service/run-qa-worker.py",
            config=CONFIG_PATH, factory_root="/srv/factory", container=container,
            app_dependency="Requires=product-factory-qa-apps.service\nAfter=product-factory-qa-apps.service")

    def directives(self, unit):
        return [line for line in unit.splitlines() if line and not line.startswith("#")]

    def test_native_unit_keeps_its_existing_lifecycle(self):
        unit = self.directives(self.render(False))
        self.assertIn("User=factory-qa", unit)
        self.assertIn("WorkingDirectory=/srv/factory", unit)
        self.assertIn("ExecStartPre=+/usr/bin/python3 -I /opt/product-factory-qa/service/run-qa-worker.py "
                      "sync --config " + CONFIG_PATH, unit)
        self.assertIn("ExecStart=/usr/bin/python3 -I /opt/product-factory-qa/service/run-qa-worker.py "
                      "run --config " + CONFIG_PATH, unit)
        self.assertFalse([line for line in unit if "docker" in line or "ExecStopPost" in line])
        self.assertFalse([line for line in unit if "@" in line])

    def test_container_unit_launches_as_root_and_always_removes_the_runner(self):
        unit = self.directives(self.render(True))
        runner = "/usr/bin/python3 -I /opt/product-factory-qa/service/run-qa-worker.py "
        self.assertIn("User=factory-qa", unit)
        self.assertIn("WorkingDirectory=/", unit)
        self.assertIn("Requires=docker.service", unit)
        self.assertIn("After=docker.service", unit)
        self.assertIn("Requires=product-factory-qa-apps.service", unit)
        self.assertIn("ExecStartPre=+" + runner + "sync --config " + CONFIG_PATH, unit)
        self.assertIn("ExecStart=+" + runner + "launch --config " + CONFIG_PATH, unit)
        self.assertIn("ExecStopPost=+" + runner + "teardown --config " + CONFIG_PATH, unit)
        self.assertIn("Restart=no", unit)
        self.assertFalse([line for line in unit if "@" in line])

    def test_container_roots_are_derived_from_the_scratch_root(self):
        runner = runner_module()
        self.assertEqual(self.installer.container_layout("/var/lib/product-factory-qa/scratch"), {
            key: "/var/lib/product-factory-qa/scratch/" + name
            for key, name in runner.SCRATCH_LAYOUT.items()
        })


LINUX_ROOT = os.geteuid() == 0 and sys.platform == "linux"


@unittest.skipUnless(LINUX_ROOT, "requires root on Linux")
class RootFixture(unittest.TestCase):
    """A root-managed tree, matching the production ancestry checks."""

    def setUp(self):
        previous = os.umask(0o022)
        self.addCleanup(os.umask, previous)
        # Hosted CI runners make /opt writable by their user, which the production
        # ancestry check rightly rejects. Use a parent this test owns instead.
        parent = Path("/var/lib/factory-qa-runner-tests")
        parent.mkdir(mode=0o755, exist_ok=True)
        parent.chmod(0o755)
        self.addCleanup(lambda: parent.rmdir() if not any(parent.iterdir()) else None)
        self.temp = tempfile.TemporaryDirectory(prefix="qa-runner-", dir=parent)
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.base.chmod(0o755)
        self.uid = self.gid = 65534
        self.runner = runner_module()
        self.runner.INSTALLATION_PENDING = self.base / "service/installation-pending"
        self.runner.SERVICE_ROOT = self.base / "service"
        self.runner.SERVICE_ROOT.mkdir(mode=0o755)
        self.scratch = self.base / "scratch"
        self.scratch.mkdir(mode=0o755)
        (self.scratch / self.runner.SCRATCH_MARKER).write_text("")
        self.config = container_config(self.runner, str(self.scratch), self.uid, self.gid)
        self.config["state"] = str(self.base / "state")
        self.config["private_root"] = str(self.base / "private")
        for name in self.runner.SCRATCH_LAYOUT.values():
            path = self.scratch / name
            path.mkdir(mode=0o700)
            os.chown(path, self.uid, self.gid)

    def write_tree(self):
        """Previous-boot leftovers, including a planted symlink to protected data."""
        protected = self.base / "protected"
        protected.mkdir(exist_ok=True)
        (protected / "keep").write_text("outside scratch")
        conversation = self.scratch / "workspaces/conversation"
        if conversation.exists():
            shutil.rmtree(conversation)
        nested = conversation / "node_modules/package"
        nested.mkdir(parents=True)
        (nested / "index.js").write_text("old")
        (self.scratch / "workspaces/conversation/escape").symlink_to(protected)
        (self.scratch / "workspaces/conversation/file-escape").symlink_to(protected / "keep")
        (self.scratch / "home/.cache").mkdir(exist_ok=True)
        (self.scratch / "home/.cache/pnpm").write_text("old store")
        (self.scratch / "artifacts/evidence.webm").write_text("old evidence")
        (self.scratch / "runs/qa-sessions").mkdir(exist_ok=True)
        for path in self.scratch.rglob("*"):
            if path.name != self.runner.SCRATCH_MARKER:
                os.chown(path, self.uid, self.gid, follow_symlinks=False)
        return protected


class ResetTests(RootFixture):
    def test_reset_removes_previous_boot_files_and_recreates_private_roots(self):
        self.write_tree()
        self.runner.reset_scratch(self.config)
        self.assertEqual(sorted(path.name for path in self.scratch.iterdir()),
                         sorted([self.runner.SCRATCH_MARKER, *self.runner.SCRATCH_LAYOUT.values()]))
        for name in self.runner.SCRATCH_LAYOUT.values():
            with self.subTest(name=name):
                info = (self.scratch / name).lstat()
                self.assertTrue(stat.S_ISDIR(info.st_mode))
                self.assertEqual((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)),
                                 (self.uid, self.gid, 0o700))
                self.assertEqual(list((self.scratch / name).iterdir()), [])
        marker = (self.scratch / self.runner.SCRATCH_MARKER).lstat()
        self.assertEqual(marker.st_uid, 0)

    def test_reset_never_follows_planted_symlinks(self):
        protected = self.write_tree()
        self.runner.reset_scratch(self.config)
        self.assertEqual((protected / "keep").read_text(), "outside scratch")

    def test_reset_creates_missing_roots(self):
        shutil.rmtree(self.scratch / "runs")
        self.runner.reset_scratch(self.config)
        self.assertEqual((self.scratch / "runs").lstat().st_uid, self.uid)

    def assertRefusedUnchanged(self, config=None):
        sentinel = self.scratch / "workspaces/sentinel"
        sentinel.write_text("retained")
        with self.assertRaises(ValueError):
            self.runner.reset_scratch(config or self.config)
        self.assertEqual(sentinel.read_text(), "retained")

    def test_refuses_without_the_installed_marker(self):
        (self.scratch / self.runner.SCRATCH_MARKER).unlink()
        self.assertRefusedUnchanged()

    def test_refuses_a_worker_owned_or_writable_scratch_root(self):
        os.chown(self.scratch, self.uid, self.gid)
        self.assertRefusedUnchanged()
        os.chown(self.scratch, 0, 0)
        self.scratch.chmod(0o777)
        self.assertRefusedUnchanged()

    def test_refuses_a_symlinked_scratch_root(self):
        link = self.base / "scratch-link"
        link.symlink_to(self.scratch)
        config = container_config(self.runner, str(link), self.uid, self.gid)
        config["private_root"] = self.config["private_root"]
        self.assertRefusedUnchanged(config)

    def test_refuses_symlinked_roots_and_unexpected_entries(self):
        target = self.base / "elsewhere"
        target.mkdir()
        shutil.rmtree(self.scratch / "runs")
        (self.scratch / "runs").symlink_to(target)
        self.assertRefusedUnchanged()
        (self.scratch / "runs").unlink()
        (self.scratch / "runs").mkdir()
        (self.scratch / "unexpected").mkdir()
        self.assertRefusedUnchanged()

    def test_refuses_roots_outside_the_scratch_layout(self):
        for key in self.runner.SCRATCH_LAYOUT:
            with self.subTest(key=key):
                config = dict(self.config)
                config[key] = str(self.base / "elsewhere")
                self.assertRefusedUnchanged(config)

    def test_refuses_overlap_with_private_credentials(self):
        config = dict(self.config)
        config["private_root"] = str(self.scratch / "home")
        self.assertRefusedUnchanged(config)


REAL_RUN = subprocess.run
OTHER_CONTAINER = "feedbeef"


class FakeDocker:
    """Named containers; only ones matching the requested name filter are touched."""

    def __init__(self, runner, image=IMAGE, platform="linux amd64"):
        self.runner = runner
        self.image = image
        self.platform = platform
        self.containers = {"0123abcd": runner.RUNNER_CONTAINER, "c4ec4c4e": runner.CHECK_CONTAINER,
                           OTHER_CONTAINER: "unrelated-app"}
        self.sticky = set()
        self.receipt = {"ok": True, "checks": ["synthetic"]}
        self.calls = []

    def matching(self, command):
        filters = option_values(command, "--filter")
        names = [item.split("=", 1)[1] for item in filters if item.startswith("name=")]
        return [container for container, name in self.containers.items()
                if all(re.search(pattern, "/" + name) for pattern in names)]

    def __call__(self, command, **options):
        if command[0] == self.runner.RM:
            return REAL_RUN(command, **options)
        self.calls.append(list(command))
        if command[0] == "/usr/bin/docker":
            # Never inherit DOCKER_HOST, a user config or credential helpers.
            assert options.get("env") == self.runner.DOCKER_ENV, options.get("env")
        if command[:3] == ["/usr/bin/docker", "image", "inspect"]:
            return subprocess.CompletedProcess(command, 0, f"{self.image} {self.platform}\n", "")
        if command[:3] == ["/usr/bin/docker", "ps", "--all"]:
            return subprocess.CompletedProcess(command, 0, "\n".join(self.matching(command)) + "\n", "")
        if command[:3] == ["/usr/bin/docker", "rm", "--force"]:
            for container in command[3:]:
                if container not in self.sticky:
                    self.containers.pop(container, None)
            return subprocess.CompletedProcess(command, 0, "", "")
        if command[:2] == ["/usr/bin/docker", "run"]:
            assert self.runner.CHECK_CONTAINER in command, command
            return subprocess.CompletedProcess(command, 0, json.dumps(self.receipt) + "\n", "")
        if command[0] == "/usr/bin/python3" and "download" in command:
            return subprocess.CompletedProcess(command, 0, "", "")
        raise AssertionError("unexpected command: " + " ".join(command))


class LifecycleTests(RootFixture):
    def setUp(self):
        super().setUp()
        credentials = self.base / "credentials"
        credentials.mkdir(mode=0o755)
        for name in ("factory_credentials.py", "private_tls.py"):
            (credentials / name).write_text("# synthetic\n")
        private = Path(self.config["private_root"])
        private.mkdir(mode=0o750)
        os.chown(private, 0, self.gid)
        runtime_env = private / "runtime.env"
        runtime_env.write_text("FACTORY_REUSABLE_WORKER_ID=slot-1\n")
        runtime_env.chmod(0o600)
        tls = self.base / "tls"
        tls.mkdir(mode=0o755)
        (tls / "ca.cert.pem").write_text("synthetic public CA\n")
        self.config.update({
            "credential_tool": str(credentials / "factory_credentials.py"),
            "runtime_env": str(runtime_env), "codex_dir": str(private / "codex"),
            "github_dir": str(private / "github"), "tls_dir": str(tls),
            "ca": str(tls / "ca.cert.pem"), "tls_ca_sha256": "b" * 64,
            "qa_app_runtime": False,
            "seccomp_profile": str(self.base / "qa-runner-seccomp.json"),
        })
        shutil.copyfile(ROOT / "tools/qa-runner-seccomp.json", self.config["seccomp_profile"])
        self.runner.APP_SOCKET = str(self.base / "apps.sock")
        self.docker = FakeDocker(self.runner)
        patcher = mock.patch.object(self.runner.subprocess, "run", self.docker)
        patcher.start()
        self.addCleanup(patcher.stop)

    def sync(self):
        startup = {"phase": "sync", "stage": "start"}
        self.runner.sync(self.config, startup)
        return startup

    def fake_clock(self, on_sleep=None):
        """Only the runner's clock is fake; sleeping advances it, so deadlines expire."""
        now = [0.0]

        def sleep(seconds):
            if on_sleep:
                on_sleep(seconds)
            now[0] += seconds

        self.runner.time = SimpleNamespace(monotonic=lambda: now[0], sleep=sleep)

    def listen(self, mode=0o660, gid=None):
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        server.bind(self.runner.APP_SOCKET)
        os.chown(self.runner.APP_SOCKET, 0, self.gid if gid is None else gid)
        os.chmod(self.runner.APP_SOCKET, mode)

    def test_sync_resets_and_installs_a_container_environment(self):
        protected = self.write_tree()
        with mock.patch.object(self.runner, "runtime_tools",
                               side_effect=AssertionError("host tools are not used")):
            self.sync()
        self.assertEqual((protected / "keep").read_text(), "outside scratch")
        self.assertEqual(list((self.scratch / "workspaces").iterdir()), [])
        # Only this boot's runner name is removed; other containers are untouched.
        self.assertEqual(set(self.docker.containers), {"c4ec4c4e", OTHER_CONTAINER})
        environment = json.loads((Path(self.config["state"]) / "runtime.json").read_text())
        self.assertEqual(environment["HOME"], str(self.scratch / "home"))
        self.assertEqual(environment["FACTORY_QA_WORKSPACE_ROOT"], str(self.scratch / "workspaces"))
        self.assertEqual(environment["PATH"], "/usr/local/bin:/usr/bin:/bin")
        # Browser settings come from the image inside the container.
        self.assertEqual([key for key in environment if key.startswith("PLAYWRIGHT_")],
                         ["PLAYWRIGHT_MCP_SECRETS_FILE"])
        fence = Path(self.config["state"]) / "attempted"
        self.assertEqual(fence.read_text(), Path("/proc/sys/kernel/random/boot_id").read_text())

    def assertSyncRefused(self, stage=None):
        self.write_tree()
        startup = {"phase": "sync", "stage": "start"}
        with self.assertRaises(ValueError):
            self.runner.sync(self.config, startup)
        if stage:
            self.assertEqual(startup["stage"], stage)
        self.assertFalse((Path(self.config["state"]) / "attempted").exists())
        self.assertFalse([call for call in self.docker.calls if "download" in call])
        self.assertTrue((self.scratch / "home/.cache/pnpm").exists())

    def test_sync_refuses_a_different_image(self):
        self.docker.image = "sha256:" + "c" * 64
        self.assertSyncRefused("runner_image")

    def test_sync_refuses_a_non_amd64_image(self):
        self.docker.platform = "linux arm64"
        self.assertSyncRefused("runner_image")

    def test_sync_refuses_when_a_stale_runner_cannot_be_removed(self):
        self.docker.sticky.add("0123abcd")
        self.fake_clock()
        self.assertSyncRefused("stale_runner_removal")

    def test_sync_waits_for_app_helper_recovery_before_reset(self):
        self.config["qa_app_runtime"] = True
        observed = []

        def helper_finishes_recovery(seconds):
            # The helper only listens after its recovery; nothing is reset before.
            observed.append((self.scratch / "home/.cache/pnpm").exists())
            if not Path(self.runner.APP_SOCKET).exists():
                self.listen()

        self.write_tree()
        self.fake_clock(on_sleep=helper_finishes_recovery)
        self.sync()
        self.assertEqual(observed, [True])
        self.assertFalse((self.scratch / "home/.cache/pnpm").exists())

    def test_sync_fails_closed_when_the_app_helper_never_listens(self):
        self.config["qa_app_runtime"] = True
        self.runner.APP_SOCKET_DEADLINE_SECONDS = 0.2
        self.assertSyncRefused("app_runtime_recovery")

    def test_sync_refuses_an_app_socket_with_the_wrong_owner_or_mode(self):
        self.config["qa_app_runtime"] = True
        for mode, gid in ((0o666, None), (0o660, 0)):
            with self.subTest(mode=oct(mode), gid=gid):
                Path(self.runner.APP_SOCKET).unlink(missing_ok=True)
                self.listen(mode, gid)
                self.assertSyncRefused("app_runtime_recovery")

    def test_launch_requires_this_boots_sync(self):
        startup = {"phase": "launch", "stage": "start"}
        with mock.patch.object(self.runner.os, "execve") as execve:
            with self.assertRaises(ValueError):
                self.runner.launch(self.config, startup, CONFIG_PATH)
            state = Path(self.config["state"])
            state.mkdir(mode=0o750)
            (state / "attempted").write_text("another-boot\n")
            (state / "runtime.json").write_text("{}")
            with self.assertRaises(ValueError):
                self.runner.launch(self.config, startup, CONFIG_PATH)
            self.assertEqual(startup["stage"], "boot_fence")
            execve.assert_not_called()

    def test_launch_refuses_unverified_inputs_after_sync(self):
        self.sync()

        def other_image():
            self.docker.image = "sha256:" + "c" * 64

        def edited_profile():
            Path(self.config["seccomp_profile"]).write_text('{"defaultAction": "SCMP_ACT_ALLOW"}')

        def missing_profile():
            Path(self.config["seccomp_profile"]).unlink()

        def missing_socket():
            self.config["qa_app_runtime"] = True
            self.runner.APP_SOCKET_DEADLINE_SECONDS = 0.2

        for name, change, stage in (("image", other_image, "runner_image"),
                                    ("edited profile", edited_profile, "runner_image"),
                                    ("missing profile", missing_profile, "runner_image"),
                                    ("app socket", missing_socket, "app_runtime_validation")):
            with self.subTest(name=name):
                saved = (dict(self.config), self.docker.image,
                         Path(self.config["seccomp_profile"]).read_bytes())
                change()
                startup = {"phase": "launch", "stage": "start"}
                with mock.patch.object(self.runner.os, "execve") as execve:
                    with self.assertRaises((ValueError, OSError)):
                        self.runner.launch(self.config, startup, CONFIG_PATH)
                    execve.assert_not_called()
                self.assertEqual(startup["stage"], stage)
                self.config, self.docker.image = saved[0], saved[1]
                Path(self.config["seccomp_profile"]).write_bytes(saved[2])

    def test_launch_execs_the_confined_runner_after_sync(self):
        self.sync()
        with mock.patch.object(self.runner.os, "execve") as execve:
            self.runner.launch(self.config, {"phase": "launch", "stage": "start"}, CONFIG_PATH)
        program, argv, environment = execve.call_args.args
        self.assertEqual(program, self.runner.DOCKER)
        self.assertEqual(environment, self.runner.DOCKER_ENV)
        self.assertEqual(argv, self.runner.runner_docker_command(
            self.config, CONFIG_PATH,
            ["/usr/bin/python3", "-I", str(self.runner.SERVICE_ROOT / "run-qa-worker.py"),
             "run", "--config", CONFIG_PATH]))

    def test_teardown_removes_only_the_runner_and_is_idempotent(self):
        startup = {"phase": "teardown", "stage": "start"}
        self.runner.teardown(self.config, startup)
        self.assertEqual(set(self.docker.containers), {"c4ec4c4e", OTHER_CONTAINER})
        calls = len(self.docker.calls)
        self.runner.teardown(self.config, startup)
        self.assertFalse([call for call in self.docker.calls[calls:] if call[1] == "rm"])

    def test_teardown_fails_when_the_runner_survives_removal(self):
        self.docker.sticky.add("0123abcd")
        self.fake_clock()
        with self.assertRaises(ValueError):
            self.runner.teardown(self.config, {"phase": "teardown", "stage": "start"})
        removals = [call for call in self.docker.calls if call[1] == "rm"]
        # Retried while the deadline allows; never past TimeoutStopSec=30.
        self.assertGreater(len(removals), 1)
        self.assertLessEqual(len(removals) * 0.5, 30)

    def test_teardown_retries_until_an_in_progress_removal_finishes(self):
        self.docker.sticky.add("0123abcd")

        def finish_removal(seconds):
            self.docker.sticky.clear()

        self.fake_clock(on_sleep=finish_removal)
        self.runner.teardown(self.config, {"phase": "teardown", "stage": "start"})
        self.assertNotIn("0123abcd", self.docker.containers)

    def run_phase(self, browser_env=None):
        """run() as the configured nonroot UID, up to its first host-only stage."""
        if not (Path(self.config["state"]) / "attempted").exists():
            self.sync()
        if browser_env is not None:
            self.config["browser_env"] = str(browser_env)
        startup = {"phase": "run", "stage": "start"}
        with mock.patch.object(self.runner.os, "geteuid", return_value=self.uid), \
                mock.patch.object(self.runner, "runtime_tools"), \
                mock.patch.object(self.runner.os, "execve") as execve:
            with self.assertRaises((ValueError, OSError)):
                self.runner.run(self.config, startup)
            execve.assert_not_called()
        return startup["stage"]

    def browser_env(self, sandbox="true"):
        browsers = self.base / "browsers"
        browsers.mkdir(mode=0o755, exist_ok=True)
        path = self.base / "qa-browser.env"
        path.write_text(
            "export PLAYWRIGHT_MCP_BROWSER=chromium\nexport PLAYWRIGHT_MCP_HEADLESS=true\n"
            f"export PLAYWRIGHT_MCP_SANDBOX={sandbox}\n"
            "export PLAYWRIGHT_MCP_EXECUTABLE_PATH=/opt/ms-playwright/chromium/chrome\n"
            f"export PLAYWRIGHT_BROWSERS_PATH={browsers}\n")
        return path

    def test_container_run_refuses_outside_its_runner(self):
        self.runner.DOCKERENV = self.base / "dockerenv"
        with mock.patch.dict(os.environ, {self.runner.CONTAINER_MARKER_ENV: "1"}):
            self.assertEqual(self.run_phase(self.browser_env()), "runner_container")
        self.runner.DOCKERENV.write_text("")
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.run_phase(self.browser_env()), "runner_container")

    def test_container_run_requires_the_images_sandboxed_browser(self):
        self.runner.DOCKERENV = self.base / "dockerenv"
        self.runner.DOCKERENV.write_text("")
        with mock.patch.dict(os.environ, {self.runner.CONTAINER_MARKER_ENV: "1"}):
            self.assertEqual(self.run_phase(self.browser_env("false")), "browser_validation")
            # Complete settings pass; the next stage needs installed credentials.
            self.assertEqual(self.run_phase(self.browser_env()), "private_auth_validation")
        # Every file the container phase and its supervisor create stays private.
        current = os.umask(0o022)
        self.assertEqual(current, 0o077)

    def test_image_browser_settings_must_be_complete_and_sandboxed(self):
        path = self.browser_env()
        self.assertEqual(self.runner.browser_settings(path)["PLAYWRIGHT_MCP_SANDBOX"], "true")
        with self.assertRaises(ValueError):
            self.runner.browser_settings(self.browser_env("false"))
        path = self.browser_env()
        path.write_text(path.read_text().replace(str(self.base / "browsers"), str(self.base / "missing")))
        with self.assertRaises(ValueError):
            self.runner.browser_settings(path)
        path.write_text("export PLAYWRIGHT_MCP_BROWSER=chromium\n")
        with self.assertRaises(ValueError):
            self.runner.browser_settings(path)

    def check(self):
        startup = {"phase": "check", "stage": "start"}
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.runner.check(self.config, startup, CONFIG_PATH)
        return output.getvalue()

    def test_check_prints_a_passing_receipt_after_removing_a_stale_check(self):
        receipt = json.loads(self.check())
        self.assertEqual(receipt, {"ok": True, "checks": ["synthetic"]})
        self.assertNotIn("c4ec4c4e", self.docker.containers)
        self.assertIn(OTHER_CONTAINER, self.docker.containers)
        run = next(call for call in self.docker.calls if call[1] == "run")
        self.assertEqual(run, self.runner.runner_docker_command(
            self.config, CONFIG_PATH, ["/usr/local/bin/node", self.runner.CONTAINER_CHECK], check=True))

    def test_check_fails_closed_on_a_failed_or_invalid_receipt(self):
        for receipt in ({"ok": False, "checks": [], "failed": "codex-workspace-sandbox"},
                        {"checks": ["synthetic"]}, ["ok"]):
            with self.subTest(receipt=receipt):
                self.docker.receipt = receipt
                with self.assertRaises(ValueError):
                    self.check()

    def test_check_refuses_an_edited_profile(self):
        Path(self.config["seccomp_profile"]).write_text('{"defaultAction": "SCMP_ACT_ALLOW"}')
        with self.assertRaises(ValueError):
            self.check()
        self.assertFalse([call for call in self.docker.calls if call[1] == "run"])

    def test_startup_failures_report_only_fixed_categories(self):
        config = self.base / "service.json"
        config.write_text(json.dumps({**self.config, "private_note": "synthetic-private-value"}))
        self.docker.sticky.add("0123abcd")
        self.docker.receipt = {"ok": False, "failed": "synthetic-private-value"}
        self.fake_clock()
        for phase, stage in (("launch", "boot_fence"), ("teardown", "runner_removal"),
                             ("check", "runner_check")):
            stderr = io.StringIO()
            with self.subTest(phase=phase), contextlib.redirect_stderr(stderr), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(self.runner.main([phase, "--config", str(config)]), 1)
            self.assertIn(f"phase={phase} stage={stage} ", stderr.getvalue())
            self.assertNotIn("synthetic-private-value", stderr.getvalue())
            self.assertNotIn(str(self.base), stderr.getvalue())


class ResetDepthTests(RootFixture):
    def test_reset_removes_trees_deeper_than_the_recursion_limit(self):
        path = self.scratch / "workspaces"
        for _ in range(1500):
            path = path / "d"
            os.mkdir(path)
        os.chown(path, self.uid, self.gid)
        self.runner.reset_scratch(self.config)
        self.assertEqual(list((self.scratch / "workspaces").iterdir()), [])

    def test_reset_never_deletes_through_a_mount_point(self):
        mountinfo = self.base / "mountinfo"
        for target in (self.scratch / "workspaces/conversation", self.scratch):
            with self.subTest(target=str(target)):
                escaped = str(target).replace(" ", "\\040")
                mountinfo.write_text(
                    "22 1 259:1 / / rw,relatime shared:1 - xfs /dev/root rw\n"
                    f"90 22 259:1 /elsewhere {escaped} rw,relatime shared:1 - xfs /dev/root rw\n")
                self.runner.MOUNTINFO = mountinfo
                sentinel = self.scratch / "workspaces/sentinel"
                sentinel.write_text("retained")
                with self.assertRaisesRegex(ValueError, "mount point"):
                    self.runner.reset_scratch(self.config)
                self.assertEqual(sentinel.read_text(), "retained")

    def test_reset_ignores_unrelated_mounts(self):
        mountinfo = self.base / "mountinfo"
        mountinfo.write_text(f"90 22 259:1 / {self.scratch}-other rw - xfs /dev/root rw\n")
        self.runner.MOUNTINFO = mountinfo
        self.runner.reset_scratch(self.config)

    def test_reset_refuses_a_marker_not_owned_by_root(self):
        os.chown(self.scratch / self.runner.SCRATCH_MARKER, self.uid, self.gid)
        sentinel = self.scratch / "workspaces/sentinel"
        sentinel.write_text("retained")
        with self.assertRaises(ValueError):
            self.runner.reset_scratch(self.config)
        self.assertEqual(sentinel.read_text(), "retained")


class InstallerContainerChecksTests(RootFixture):
    def setUp(self):
        super().setUp()
        self.installer = installer_module()
        self.docker = FakeDocker(self.runner)
        patcher = mock.patch.object(self.runner.subprocess, "run", self.docker)
        patcher.start()
        self.addCleanup(patcher.stop)
        home = self.base / "worker-home"
        home.mkdir()
        self.identity = SimpleNamespace(pw_uid=self.uid, pw_gid=self.gid, pw_dir=str(home))
        self.socket = self.base / "docker.sock"
        self.installer.DOCKER_SOCKET = self.socket
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        server.bind(str(self.socket))
        os.chown(self.socket, 0, 0)
        os.chmod(self.socket, 0o660)
        # `docker info` only; the runner module keeps the fake Docker above.
        self.installer.subprocess = SimpleNamespace(
            run=lambda *args, **options: subprocess.CompletedProcess(args, 0), DEVNULL=subprocess.DEVNULL)

    def args(self, scratch):
        return SimpleNamespace(runner_image=IMAGE, scratch_root=str(scratch), user="nobody",
                               qa_app_runtime=False, tool_bin="/opt/product-factory-qa/host/bin")

    def test_creates_a_marked_scratch_root(self):
        scratch = self.base / "new-scratch"
        self.installer.container_checks(self.runner, self.args(scratch), self.identity)
        marker = (scratch / self.runner.SCRATCH_MARKER).lstat()
        self.assertEqual((marker.st_uid, stat.S_ISREG(marker.st_mode)), (0, True))
        self.assertEqual(stat.S_IMODE(scratch.lstat().st_mode), 0o755)
        # A rerun adopts its own marked root.
        self.installer.container_checks(self.runner, self.args(scratch), self.identity)

    def test_refuses_to_adopt_a_nonempty_unmarked_directory(self):
        scratch = self.base / "occupied"
        scratch.mkdir(mode=0o755)
        (scratch / "data").write_text("keep")
        with self.assertRaisesRegex(ValueError, "nonempty"):
            self.installer.container_checks(self.runner, self.args(scratch), self.identity)
        self.assertFalse((scratch / self.runner.SCRATCH_MARKER).exists())

    def test_refuses_protected_or_overlapping_scratch_roots(self):
        for scratch in ("/etc/product-scratch", "/opt/product-factory-qa/scratch",
                        "/var/lib/product-factory-qa/recovery/scratch",
                        "/var/lib/product-factory-qa-apps", self.identity.pw_dir + "/scratch"):
            with self.subTest(scratch=scratch), self.assertRaisesRegex(ValueError, "dedicated"):
                self.installer.container_checks(self.runner, self.args(scratch), self.identity)
            self.assertFalse(Path(scratch).exists() and Path(scratch, self.runner.SCRATCH_MARKER).exists())

    def test_refuses_a_worker_with_docker_socket_access(self):
        scratch = self.base / "scratch-docker"
        for mode, gid in ((0o666, 0), (0o660, self.gid)):
            with self.subTest(mode=oct(mode), gid=gid):
                os.chown(self.socket, 0, gid)
                os.chmod(self.socket, mode)
                with self.assertRaisesRegex(ValueError, "Docker socket"):
                    self.installer.container_checks(self.runner, self.args(scratch), self.identity)
                self.assertFalse(scratch.exists())

    def test_refuses_an_unloaded_image(self):
        self.docker.image = "sha256:" + "c" * 64
        with self.assertRaisesRegex(ValueError, "linux/amd64"):
            self.installer.container_checks(self.runner, self.args(self.base / "s"), self.identity)


REQUIRE_RUN_PATH = os.environ.get("FACTORY_QA_RUNNER_SMOKE") == "1"


class ProductionRunPathTests(RootFixture):
    """The exact launch argv against the real image, up to the first networked credential check.

    Everything before `gh auth status` runs for real: the bind mounts and their
    ownership, runtime.json through the group, /.dockerenv, the image's tools and
    browser settings, the private auth files and the app helper socket.
    """

    # Opted in (CI): run or fail, never skip. Otherwise run only where possible.
    __unittest_skip__ = not (REQUIRE_RUN_PATH or (LINUX_ROOT and os.environ.get("FACTORY_QA_RUNNER_IMAGE")))
    __unittest_skip_why__ = "requires root on Linux, Docker and FACTORY_QA_RUNNER_IMAGE (an image ID)"

    def setUp(self):
        if REQUIRE_RUN_PATH:
            self.assertTrue(LINUX_ROOT, "FACTORY_QA_RUNNER_SMOKE requires root on Linux")
            self.assertRegex(os.environ.get("FACTORY_QA_RUNNER_IMAGE", ""), r"^sha256:[0-9a-f]{64}$")
        super().setUp()

    def test_runner_reaches_credential_validation_in_the_real_image(self):
        image = os.environ["FACTORY_QA_RUNNER_IMAGE"]
        runner = self.runner
        runner.APP_SOCKET = str(self.base / "apps.sock")
        service = runner.SERVICE_ROOT
        shutil.copyfile(ROOT / "tools/run-qa-worker.py", service / "run-qa-worker.py")
        (service / "qa-app-command.ts").write_text("// synthetic\n")
        private = Path(self.config["private_root"])
        private.mkdir(mode=0o750)
        os.chown(private, 0, self.gid)
        (private / "runtime.env").write_text("FACTORY_REUSABLE_WORKER_ID=slot-1\n")
        tls = self.base / "tls"
        tls.mkdir(mode=0o755)
        (tls / "ca.cert.pem").write_text("synthetic public CA\n")
        credentials = self.base / "credentials"
        credentials.mkdir(mode=0o755)
        for name in ("factory_credentials.py", "private_tls.py"):
            (credentials / name).write_text("# synthetic\n")
        config_path = self.base / "service.json"
        self.config.update({
            "runner_image": image, "state": str(self.base / "state"),
            "credential_tool": str(credentials / "factory_credentials.py"),
            "runtime_env": str(private / "runtime.env"), "codex_dir": str(private / "codex"),
            "github_dir": str(private / "github"), "tls_dir": str(tls),
            "ca": str(tls / "ca.cert.pem"), "tls_ca_sha256": "b" * 64,
            "seccomp_profile": str(self.base / "qa-runner-seccomp.json"), "qa_app_runtime": True,
        })
        shutil.copyfile(ROOT / "tools/qa-runner-seccomp.json", self.config["seccomp_profile"])
        config_path.write_text(json.dumps(self.config))
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        server.bind(runner.APP_SOCKET)
        os.chown(runner.APP_SOCKET, 0, self.gid)
        os.chmod(runner.APP_SOCKET, 0o660)

        def fake_download(command, **options):
            if command[0] == "/usr/bin/python3" and "download" in command:
                for directory, name in (("codex", "auth.json"), ("codex", "config.toml"),
                                        ("github", "hosts.yml")):
                    path = private / directory
                    path.mkdir(mode=0o700, exist_ok=True)
                    os.chown(path, self.uid, self.gid)
                    (path / name).write_text("synthetic: true\n")
                    os.chown(path / name, self.uid, self.gid)
                    (path / name).chmod(0o600)
                secrets = private / "playwright-secrets.env"
                secrets.write_text("SYNTHETIC=1\n")
                os.chown(secrets, self.uid, self.gid)
                secrets.chmod(0o600)
                return subprocess.CompletedProcess(command, 0, "", "")
            return REAL_RUN(command, **options)

        with mock.patch.object(runner.subprocess, "run", fake_download):
            runner.sync(self.config, {"phase": "sync", "stage": "start"})
            argv = runner.runner_docker_command(self.config, str(config_path), [
                "/usr/bin/python3", "-I", str(service / "run-qa-worker.py"),
                "run", "--config", str(config_path)])
        self.addCleanup(REAL_RUN, [runner.DOCKER, "rm", "--force", runner.RUNNER_CONTAINER],
                        capture_output=True)
        result = REAL_RUN(argv, env=runner.DOCKER_ENV, capture_output=True, text=True, timeout=180)
        self.assertNotEqual(result.returncode, 0)
        # Synthetic GitHub credentials are the first thing that may fail.
        self.assertIn("phase=run stage=github_auth_status ", result.stderr)


if __name__ == "__main__":
    unittest.main()
