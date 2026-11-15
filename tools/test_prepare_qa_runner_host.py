"""QA runner host preparation failure inventory, written before implementation.

- A tag or short ID is accepted instead of an image ID.
- An archive whose SHA256 differs from the publication receipt is loaded.
- A loaded image with another ID, or a non-linux/amd64 image, is accepted.
- Preparation runs on an active QA host, or as nonroot.
- A symlinked or worker-writable destination redirects root-owned files.
- Node that does not run on the host, or app packages that differ from the
  root app helper's pins, replace a working installation.
- A temporary container is left behind on success or failure.
- Preparation runs while a Factory worker process is alive.
- Success leaves anything but root-owned, non-writable Node and packages.

This runs the real script in a disposable AL2023 container (it replaces
/usr/bin/docker there). Docker, dnf and systemctl are simulated:
  docker run --rm -v "$PWD/tools:/src:ro" -e FACTORY_DISPOSABLE_HOST=1 amazonlinux:2023 \\
    bash -c 'cp -r /src /tools && python3 -B -m unittest discover -s /tools -p test_prepare_qa_runner_host.py'
"""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name("prepare-qa-runner-host.sh")
IMAGE = "sha256:" + "d" * 64
PREFIX = Path("/opt/product-factory-qa/host")

FAKE_DOCKER = r'''#!/usr/bin/env python3
import json, os, shutil, sys
from pathlib import Path
state = Path(os.environ["FAKE_DOCKER_STATE"])
config = json.loads((state / "config.json").read_text())
log = state / "calls.log"
with log.open("a") as stream:
    stream.write(json.dumps(sys.argv[1:]) + "\n")
args = sys.argv[1:]
if args[:2] == ["image", "inspect"]:
    if not config["loaded"] and not (state / "loaded").exists():
        sys.exit(1)
    print(config["inspect"])
elif args[0] == "load":
    (state / "loaded").write_text("")
elif args[0] == "create":
    (state / "containers").mkdir(exist_ok=True)
    (state / "containers" / "c1").write_text("")
    print("c1")
elif args[0] == "cp":
    source, target = args[-2], args[-1]
    name = source.split(":", 1)[1]
    if name == "/usr/local/bin/node":
        shutil.copyfile(state / "node", target)
        os.chmod(target, 0o777)
    else:
        package = Path(target)
        package.mkdir(parents=True)
        version = config["versions"][Path(name).name]
        (package / "package.json").write_text(json.dumps({"version": version}))
        (package / "index.js").write_text("module.exports = {};\n")
        # Image files may be writable by anyone; preparation must not keep that.
        for path in (package, package / "package.json", package / "index.js"):
            os.chmod(path, 0o777)
elif args[:2] == ["rm", "--force"]:
    for container in args[2:]:
        (state / "containers" / container).unlink(missing_ok=True)
else:
    sys.exit(9)
'''

# Only the version probe is simulated; package pins are checked by the script itself.
FAKE_NODE = r'''#!/usr/bin/env bash
if [[ "$1" = --version ]]; then echo "${FAKE_NODE_VERSION:-v22.21.1}"; exit 0; fi
exit 9
'''


@unittest.skipUnless(os.environ.get("FACTORY_DISPOSABLE_HOST") == "1" and os.geteuid() == 0
                     and Path("/etc/os-release").read_text().find('ID="amzn"') >= 0,
                     "requires a disposable AL2023 root container")
class PrepareRunnerHostTests(unittest.TestCase):
    def setUp(self):
        self.state = Path(tempfile.mkdtemp(prefix="fake-docker-"))
        self.addCleanup(shutil.rmtree, self.state)
        self.bin = self.state / "bin"
        self.bin.mkdir()
        for name, body in (("dnf", "#!/bin/sh\nexit 0\n"),
                           ("systemctl", "#!/bin/sh\n[ \"$1\" = is-active ] && exit 3\nexit 0\n")):
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)
        (self.state / "node").write_text(FAKE_NODE)
        (self.state / "node").chmod(0o755)
        Path("/usr/bin/docker").write_text(FAKE_DOCKER)
        Path("/usr/bin/docker").chmod(0o755)
        self.write_config()
        shutil.rmtree("/opt/product-factory-qa", ignore_errors=True)

    def write_config(self, **changes):
        config = {"loaded": True, "inspect": f"{IMAGE} linux amd64",
                  "versions": {"dotenv": "17.3.1", "valibot": "1.5.0"}, **changes}
        (self.state / "config.json").write_text(json.dumps(config))

    def prepare(self, *args, **environment):
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env={"PATH": f"{self.bin}:/usr/sbin:/usr/bin:/bin", "FAKE_DOCKER_STATE": str(self.state),
                 **environment},
            capture_output=True, text=True, timeout=60)

    def calls(self):
        log = self.state / "calls.log"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def assertNoContainers(self):
        containers = self.state / "containers"
        self.assertEqual(list(containers.iterdir()) if containers.exists() else [], [])

    def assertRefused(self, result):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse((PREFIX / "bin/node").exists())
        self.assertNoContainers()

    def test_installs_root_owned_node_and_app_packages_from_the_image(self):
        result = self.prepare("--image-id", IMAGE)
        self.assertEqual(result.returncode, 0, result.stderr)
        for path in (PREFIX / "bin/node", PREFIX / "app-packages/node_modules/dotenv",
                     PREFIX / "app-packages/node_modules/dotenv/package.json",
                     PREFIX / "app-packages/node_modules/valibot/package.json"):
            with self.subTest(path=str(path)):
                info = path.stat()
                self.assertEqual((info.st_uid, info.st_gid), (0, 0))
                self.assertFalse(info.st_mode & 0o022)
        self.assertEqual(stat.S_IMODE((PREFIX / "bin/node").stat().st_mode), 0o755)
        self.assertIn(["create", "--pull", "never", "--network", "none", IMAGE, "/bin/true"], self.calls())
        self.assertNoContainers()

    def test_verified_archive_is_loaded(self):
        archive = self.state / "image.tar"
        archive.write_bytes(b"synthetic archive")
        digest = subprocess.run(["sha256sum", str(archive)], capture_output=True, text=True,
                                check=True).stdout.split()[0]
        self.write_config(loaded=False)
        result = self.prepare("--image-id", IMAGE, "--archive", str(archive), "--archive-sha256", digest)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(["load", "--quiet", "--input", str(archive)], self.calls())

    def test_refuses_an_archive_that_differs_from_its_receipt(self):
        archive = self.state / "image.tar"
        archive.write_bytes(b"synthetic archive")
        result = self.prepare("--image-id", IMAGE, "--archive", str(archive), "--archive-sha256", "0" * 64)
        self.assertRefused(result)
        self.assertFalse([call for call in self.calls() if call[0] == "load"])

    def test_refuses_tags_and_short_ids(self):
        for image in ("factory-coordinator:abc", "sha256:abc", IMAGE.upper()):
            with self.subTest(image=image):
                self.assertRefused(self.prepare("--image-id", image))
                self.assertEqual(self.calls(), [])

    def test_refuses_another_image_or_platform(self):
        for inspect in (f"sha256:{'e' * 64} linux amd64", f"{IMAGE} linux arm64"):
            with self.subTest(inspect=inspect):
                self.write_config(inspect=inspect)
                self.assertRefused(self.prepare("--image-id", IMAGE))
                self.assertFalse([call for call in self.calls() if call[0] == "create"])

    def test_refuses_mismatched_node_or_packages_without_replacing_a_working_install(self):
        self.assertEqual(self.prepare("--image-id", IMAGE).returncode, 0)
        before = (PREFIX / "bin/node").read_bytes()
        self.write_config(versions={"dotenv": "17.3.1", "valibot": "9.9.9"})
        self.assertNotEqual(self.prepare("--image-id", IMAGE).returncode, 0)
        # Correct packages: only the Node version can cause this refusal.
        self.write_config()
        self.assertNotEqual(self.prepare("--image-id", IMAGE, FAKE_NODE_VERSION="v24.0.0").returncode, 0)
        self.assertEqual((PREFIX / "bin/node").read_bytes(), before)
        package = json.loads((PREFIX / "app-packages/node_modules/valibot/package.json").read_text())
        self.assertEqual(package["version"], "1.5.0")
        self.assertNoContainers()

    def test_refuses_symlinked_or_writable_destinations(self):
        target = Path(tempfile.mkdtemp(dir="/opt"))
        self.addCleanup(shutil.rmtree, target, True)
        Path("/opt/product-factory-qa").mkdir(mode=0o755)
        PREFIX.symlink_to(target)
        self.assertNotEqual(self.prepare("--image-id", IMAGE).returncode, 0)
        self.assertEqual(list(target.iterdir()), [])
        PREFIX.unlink()
        PREFIX.mkdir(mode=0o755)
        PREFIX.chmod(0o777)
        self.assertNotEqual(self.prepare("--image-id", IMAGE).returncode, 0)
        self.assertFalse((PREFIX / "bin").exists())

    def test_refuses_an_active_host(self):
        (self.bin / "systemctl").write_text("#!/bin/sh\nexit 0\n")
        self.assertRefused(self.prepare("--image-id", IMAGE))
        self.assertEqual(self.calls(), [])

    def test_refuses_while_a_factory_worker_process_is_alive(self):
        # Like `node /app/src/worker/reusable-worker-main.ts`: the script is an argument.
        worker = subprocess.Popen(["python3", "-c", "import time; time.sleep(60)",
                                   "/app/src/worker/reusable-worker-main.ts"])
        self.addCleanup(worker.wait)
        self.addCleanup(worker.kill)
        self.assertRefused(self.prepare("--image-id", IMAGE))
        self.assertEqual(self.calls(), [])

    def test_refuses_to_run_as_nonroot(self):
        result = subprocess.run(
            ["bash", str(SCRIPT), "--image-id", IMAGE],
            env={"PATH": f"{self.bin}:/usr/sbin:/usr/bin:/bin", "FAKE_DOCKER_STATE": str(self.state)},
            capture_output=True, text=True, timeout=60, user=65534, group=65534, extra_groups=[])
        self.assertRefused(result)
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
