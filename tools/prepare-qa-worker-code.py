#!/usr/bin/env python3
"""Prepare code against an idle, installed native runtime; never switch it.

Dependencies stay in their original release. Retain that release while any
code-only release references it. Root administrators are trusted; no service,
mailbox, credentials, boot fence, cache or evidence are modified.
"""

import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import types

ROOT = Path(__file__).absolute().parent.parent
CONTRACT = ("Dockerfile", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
            "tools/prepare-qa-worker.sh")


def trusted_module(path):
    # Read verified source, not potentially stale/untrusted bytecode.
    for item in (path, *path.parents):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Untrusted preparation tools")
    if not path.is_file():
        raise ValueError("Missing preparation tools")
    module = types.ModuleType(path.stem)
    exec(compile(path.read_text(), str(path), "exec"), module.__dict__)
    return module


def load_host():
    return trusted_module(ROOT / "src/recovery/native-host.py")


def load_runner():
    return trusted_module(ROOT / "tools/run-qa-worker.py")


def as_worker(command, *, config, cwd):
    environment = {
        "HOME": config["home"], "USER": config["user"], "LOGNAME": config["user"],
        "PATH": config["tool_bin"] + ":/usr/bin:/bin", "LANG": "C.UTF-8", "CI": "1",
        "PLAYWRIGHT_BROWSERS_PATH": config["home"] + "/.cache/ms-playwright",
    }
    result = subprocess.run(
        ["/usr/sbin/runuser", "-u", config["user"], "--", "/usr/bin/env", "-i",
         *(key + "=" + value for key, value in environment.items()), *command],
        cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True,
        timeout=20, check=True, env={"PATH": "/usr/sbin:/usr/bin:/bin"},
    )
    return result.stdout.strip()


def prepare(args, host):
    host.require(os.geteuid() == 0, "privileges")
    cfg = host.read_json(host.CONFIG)
    cfg_bytes = host.CONFIG.read_bytes()
    old, target, workspace = [
        host.canonical(value) for value in (args.previous, args.factory_root, args.workspace_root)
    ]
    user = pwd.getpwnam(args.user)
    host.require(args.user == cfg.get("user") == "factory-qa"
                 and cfg.get("uid") == user.pw_uid == host.WORKER_UID
                 and cfg.get("gid") == user.pw_gid
                 and cfg.get("home") == user.pw_dir
                 and cfg.get("factory_root") == str(old)
                 and cfg.get("workspace_root") == str(workspace), "config")
    host.require(target != old and target.parent == old.parent, "release-path")
    owners = {host.ROOT_UID, host.WORKER_UID}
    for path in (old, target, workspace):
        host.checked(path, directory=True, owners=owners)
    for key in ("workspace_root", "artifact_root", "agent_run_root", "private_root"):
        if key in cfg:
            protected = host.canonical(cfg[key])
            host.require(not target.is_relative_to(protected)
                         and not protected.is_relative_to(target), "release-path")
    host.checked(target / "src/worker/reusable-worker-main.ts", owners=owners)

    def contract():
        for name in CONTRACT:
            for release in (old, target):
                host.checked(release / name, owners=owners)
            host.require((old / name).read_bytes() == (target / name).read_bytes(),
                         "full-preparation-required")

    contract()
    boot = (host.PROC / "sys/kernel/random/boot_id").read_text().strip()
    host.idle(boot, cfg["user"])
    runner = load_runner()
    runner.require_complete_installation()
    host.require(cfg["tool_bin"] == "/opt/product-factory-qa/bin"
                 and cfg["browser_env"] == "/opt/product-factory-qa/qa-browser.env",
                 "config")
    runner.runtime_tools(cfg["tool_bin"])
    browser = runner.env_data(cfg["browser_env"], runner.BROWSER_KEYS, exports=True)
    host.require(set(browser) == runner.BROWSER_KEYS and all(
        browser[key] == value for key, value in {
            "PLAYWRIGHT_MCP_BROWSER": "chromium",
            "PLAYWRIGHT_MCP_HEADLESS": "true", "PLAYWRIGHT_MCP_SANDBOX": "true",
            "PLAYWRIGHT_BROWSERS_PATH": cfg["home"] + "/.cache/ms-playwright",
        }.items()), "browser-preparation")
    package = json.loads((target / "package.json").read_text())
    dockerfile = (target / "Dockerfile").read_text()
    # Source pins come from the matched release contract, not a second manifest.
    versions = {
        "node": "v" + re.search(r"FROM node:([\d.]+)-bookworm-slim", dockerfile)[1],
        "codex": "codex-cli " + re.search(r"/rust-v([\d.]+)/", dockerfile)[1],
        "gh": "gh version " + re.search(r"/cli/cli/releases/download/v([\d.]+)/", dockerfile)[1],
        "pnpm": package["packageManager"].removeprefix("pnpm@"),
    }
    for name, version in versions.items():
        actual = as_worker([cfg["tool_bin"] + "/" + name, "--version"],
                           config=cfg, cwd=target).splitlines()[0]
        host.require(actual == version or (name == "gh" and actual.startswith(version + " ")),
                     "runtime-drift")
    # A previous code-only release may already point straight to the original
    # prepared tree. Never link through a chain or outside this release namespace.
    existing = old / "node_modules"
    if existing.is_symlink():
        host.require(existing.lstat().st_uid == host.ROOT_UID, "permissions")
    dependencies = existing.resolve(strict=True)
    host.require(dependencies.name == "node_modules"
                 and dependencies.parent.parent == old.parent, "dependency-path")
    host.checked(dependencies, directory=True, owners=owners)
    dependency_release = dependencies.parent
    for name in CONTRACT:
        host.checked(dependency_release / name, owners=owners)
        host.require((dependency_release / name).read_bytes() == (target / name).read_bytes(),
                     "full-preparation-required")
    destination = target / "node_modules"
    created = None
    try:
        if destination.exists() or destination.is_symlink():
            host.require(destination.is_symlink()
                         and destination.lstat().st_uid == host.ROOT_UID
                         and os.readlink(destination) == str(dependencies), "destination-occupied")
        else:
            destination.symlink_to(dependencies, target_is_directory=True)
            created = destination.lstat().st_ino
        # No dependency installer, native rebuild, network call or model turn.
        # Run as the dedicated user, with no operator environment/credentials.
        as_worker([cfg["tool_bin"] + "/node", "-e", """
const fs = require("node:fs");
const path = require("node:path");
const p = JSON.parse(fs.readFileSync("package.json"));
for (const [name, version] of Object.entries({...p.dependencies, ...p.devDependencies})) {
  const installed = JSON.parse(fs.readFileSync(path.join("node_modules", name, "package.json")));
  if (installed.version !== version) throw new Error("Dependency drift");
}
require("better-sqlite3")(":memory:").close();
fs.accessSync(process.argv[1], fs.constants.X_OK);
""", browser["PLAYWRIGHT_MCP_EXECUTABLE_PATH"]], config=cfg, cwd=target)
        host.idle(boot, cfg["user"])
        contract()
        host.require(host.CONFIG.read_bytes() == cfg_bytes, "config-changed")
        return {"mode": "code-only", "factoryRoot": str(target),
                "dependenciesFrom": str(dependency_release), "serviceChanged": False,
                "downloads": False}
    except Exception:
        if (created is not None and destination.is_symlink()
                and destination.lstat().st_ino == created
                and os.readlink(destination) == str(dependencies)):
            destination.unlink()
        raise


def main(argv=None):
    try:
        host = load_host()
        parser = host.Parser(description=__doc__)
        parser.add_argument("--user", required=True)
        parser.add_argument("--factory-root", required=True)
        parser.add_argument("--workspace-root", required=True)
        parser.add_argument("--from", dest="previous", required=True)
        print(json.dumps(prepare(parser.parse_args(argv), host), sort_keys=True))
        return 0
    except Exception as error:
        # Never expose subprocess output, configuration values or private paths.
        category = str(error) if "host" in locals() and isinstance(error, host.Refusal) else "preparation-unknown"
        print(json.dumps({"error": category}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
