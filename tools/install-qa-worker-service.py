#!/usr/bin/env python3
"""Explicit opt-in service installation; prerequisite preparation never calls this."""

import argparse
import grp
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import types

HELP = """Install only on a prepared idle AL2023 host; no credentials on arguments.
USER must already exist, dedicated/nonroot, with writable HOME, factory checkout,
and private work/artifact/run roots. --credential-tool is installed root-owned
factory_credentials.py; requires host Python3/AWS CLI/OpenSSL and instance-role
access to factory-credentials-ACCOUNT-REGION. --private-root must already be a
root:USER-group0750 directory outside checkout/workspaces/evidence/HOME.
Install factory_credentials.py and its private_tls.py companion side by side in
a root-managed directory first (for example /opt/product-factory-qa/credentials);
never execute root credential code from the runtime-writable factory checkout.
--tls-ca-sha256 is the out-of-band trusted CA PEM SHA256 from the TLS manifest;
never calculate trust from the same S3 download being verified.
Run this installer with run-qa-worker.py and qa-worker.service beside it in a
root-owned, nonwritable directory, not the runtime-writable factory checkout.
Invoke it with /usr/bin/python3 -I to isolate Python from inherited search paths.
--tool-bin and node/gh/codex/codex-code-mode-host (including symlink targets)
must be root-managed. Keep the complete Codex package layout, including its
codex-package.json, codex-resources/bwrap and codex-path/rg, beside bin/.
Creates unit/config, then daemon-reload. No start, AWS call, package installation
or preparation. --enable explicitly enables future power-on; otherwise existing
enablement is unchanged. Merely preparing prerequisites never installs a service.

Normal lifecycle: coordinator reserves/publishes mailbox before EC2 power-on;
service downloads auth/config/CA as root on HOST then execs existing native
reusable-worker-main as USER. One supervisor per boot; serialized invocation
leases; Restart=no. Coordinator verifies cleanup, then stops EC2 after
FACTORY_QA_WORKER_IDLE_TIMEOUT_MS (coordinator env, default 120000).
Credentials sync once per boot; the attempted fence and Restart=no still apply.
--download-qa-envs opts in to copying the client, server, parser and social-data-
package envs at boot into /etc/factory-private/qa-env/REPOSITORY.env,
root:root0600 with a root:root0700 parent. Publish all four objects first:
missing/invalid downloads fail startup before a lease.
The files are not sourced or passed to agents. Local permissions hide them from the
worker UID; agents sharing the instance role could still download it from S3.
--qa-app-runtime also opts in to downloads and installs the separate root app
service. First run prepare-qa-app-runtime.sh on a verified idle host. It requires
an active Docker daemon, a worker identity without Docker access, and pinned
root-managed dotenv/valibot packages at --qa-app-packages. Install the app runtime,
command helper and app unit template beside this installer in its trusted source
directory. The installer publishes all code/config/vendor files behind the same
installation fence; it does not start a QA or app service. Agent-selected commands
receive a fixed app profile in isolated app containers; the native agent sees only
the sanitized client env. Local-backend runs get fresh pgvector PostgreSQL and
one shared Redis; the agent still chooses migrations, seeds, builds and startup.
Do not add the worker to the docker group. Stop/reconcile before maintenance.
There is no separate warm/one-shot lifecycle. Failure never acknowledges cleanup.
systemctl stop is emergency process termination, NOT verified cleanup. Never
restart/reboot an uncertain active lease.

First start: sudo systemctl start product-factory-qa.service ONLY after coordinator
reserved/published a lease and no jobs run. Repair before a lease starts can retry
a failed sync. Once /run/product-factory-qa/attempted exists, same-boot start is fenced
(even reset-failed/restart). Recovery needs coordinator reconciliation/quarantine
and confirmed idle host; a new boot clears the fence. Never delete it to replay a
mailbox. Before maintenance disable the idle unit; re-enable before controlled
power-on. This installer refuses active units, but cannot prove arbitrary manual
jobs are idle: operator must verify that prerequisite.
Publication creates a durable installation-pending marker. Interrupted or failed
installation fences starts even when previous files were restored. Do not remove
the marker to bypass recovery: reconcile/quarantine any uncertain lease, confirm
the host is idle, disable the unit, then rerun this installer with the intended
complete configuration. Only a successful install/reload removes the marker.

runtime.env is single-line KEY=value (optional quoting, no export/interpolation/
multiline). Region is pinned by installation (AWS_* keys are forbidden).
Other pinned identities:
FACTORY_REUSABLE_WORKER_ID, FACTORY_WORKER_HTTPS_ORIGIN
(https://coordinator.factory.internal:3212). Optional keys: QA client/backend
targets, staging URLs/local ports, evidence mode/bucket/region/download settings,
FACTORY_AGENT_RUN_TIMEOUT_MS, PLAYWRIGHT_MCP_SECRETS_FILE. Unknown keys fail closed.
Static AWS keys, PATH, NODE_OPTIONS and TLS bypasses are never inherited.
CODEX_HOME/GH_CONFIG_DIR point to private downloads; GitHub uses gh's Git helper,
not token URLs/arguments. Trust is public CA only at TLS_DIR/ca.cert.pem via
NODE_EXTRA_CA_CERTS. qa-browser.env is preparation's four worker-only MCP exports.
Runtime silently checks gh auth status and codex login status, 20 seconds each,
before reading the mailbox; either failure is fatal, never retried. GitHub status
is not proof of repository scopes; the actual clone owns that access check.
Credential sync installs the curated Codex config.toml and playwright-secrets.env.
PLAYWRIGHT_MCP_SECRETS_FILE is pinned to private-root/playwright-secrets.env;
runtime.env cannot redirect it. All auth/config/login secrets must remain outside
checkout/workspaces/evidence.
"""


def trusted_source(path):
    for item in (path, *path.parents):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Installer sources must be root-managed")
    if not path.is_file():
        raise ValueError("Installer sources must be regular files")
    return path


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def stage_file(path, content, mode, gid=0):
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + "-", dir=path.parent)
    temporary = Path(temporary)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fchown(stream.fileno(), 0, gid)
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        return temporary
    except BaseException:
        temporary.unlink()
        raise


def publish(module, artifacts, marker, activate):
    """A durable fence spans publication/reload; ordinary errors restore files."""
    staged, backups, published = {}, {}, []
    module.root_path(marker.parent)
    if marker.exists() or marker.is_symlink():
        module.root_file(marker)
    # Validate the complete destination set before creating or replacing anything.
    for path, content, mode in artifacts:
        module.root_path(path.parent)
        if path.exists() or path.is_symlink():
            module.root_file(path)
    try:
        for path, content, mode in artifacts:
            staged[path] = stage_file(path, content.encode(), mode)
            backups[path] = (
                stage_file(path, path.read_bytes(), stat.S_IMODE(path.stat().st_mode),
                           path.stat().st_gid)
                if path.exists() else None
            )
        fence = stage_file(marker, b"Installation incomplete; reconcile idle host and rerun installer.\n", 0o644)
        try:
            os.replace(fence, marker)
            fsync_directory(marker.parent)
        finally:
            fence.unlink(missing_ok=True)
        try:
            for path, content, mode in artifacts:
                os.replace(staged[path], path)
                published.append(path)
                fsync_directory(path.parent)
            activate()
        except BaseException:
            # Keep the fence even after successful rollback: systemd may have
            # loaded a new unit, and operator reconciliation is still required.
            for path in reversed(published):
                backup = backups[path]
                if backup is None:
                    path.unlink()
                else:
                    os.replace(backup, path)
                fsync_directory(path.parent)
            raise
        marker.unlink()
        fsync_directory(marker.parent)
    finally:
        for temporary in (*staged.values(), *backups.values()):
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__, epilog=HELP,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("user", "factory-root", "workspace-root", "artifact-root",
                 "agent-run-root", "private-root", "credential-tool", "account-id",
                 "region", "worker-id"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--tool-bin", default="/opt/product-factory-qa/bin")
    parser.add_argument("--browser-env", default="/opt/product-factory-qa/qa-browser.env")
    parser.add_argument("--tls-dir", default="/etc/factory/tls")
    parser.add_argument("--tls-ca-sha256", required=True)
    parser.add_argument("--enable", action="store_true")
    parser.add_argument("--download-qa-envs", dest="qa_envs_download", action="store_true")
    parser.add_argument("--qa-app-runtime", action="store_true")
    parser.add_argument("--qa-deployments", action="store_true", help="Install private read-only staging deployment lookup through the root app helper; requires --qa-app-runtime and a private worker/deployments.json S3 object.")
    parser.add_argument("--qa-app-packages", default="/opt/product-factory-qa/app-packages/node_modules")
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise ValueError("Service installation requires root")
    release = {}
    for line in Path("/etc/os-release").read_text().splitlines():
        key, separator, value = line.partition("=")
        if separator and key in {"ID", "VERSION_ID"}:
            release[key] = shlex.split(value)[0]
    if release != {"ID": "amzn", "VERSION_ID": "2023"} or platform.machine() != "x86_64":
        raise ValueError("Only AL2023 x86-64 is supported")
    identity = pwd.getpwnam(args.user)
    if identity.pw_uid == 0 or not re.fullmatch(r"[a-z_][a-z0-9_-]*", args.user):
        raise ValueError("Use a dedicated nonroot Unix user")
    group = grp.getgrgid(identity.pw_gid)
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*", group.gr_name) or (
        set(group.gr_mem) - {args.user}
    ) or any(user.pw_gid == identity.pw_gid and user.pw_uid != identity.pw_uid
             for user in pwd.getpwall()):
        raise ValueError("Runtime identity needs a private Unix group")
    if not re.fullmatch(r"\d{12}", args.account_id) or not re.fullmatch(
        r"[a-z]{2}(?:-[a-z]+)+-\d+", args.region
    ) or not re.fullmatch(r"slot-[1-9]\d*", args.worker_id):
        raise ValueError("Invalid account/region/worker identity")
    if not re.fullmatch(r"[0-9a-f]{64}", args.tls_ca_sha256):
        raise ValueError("An out-of-band trusted CA SHA256 is required")
    config = vars(args).copy()
    config.pop("enable")
    config.pop("qa_app_packages")
    if args.qa_deployments and not args.qa_app_runtime:
        raise ValueError("Deployment metadata requires the root app runtime")
    if args.qa_deployments:
        config["qa_deployments"] = True
    if args.qa_app_runtime:
        config["qa_envs_download"] = True
    for key, value in config.items():
        if key.endswith(("root", "dir", "env", "tool", "bin")):
            if not re.fullmatch(r"/[A-Za-z0-9_./-]+", value) or Path(value).resolve() != Path(value):
                raise ValueError("Use canonical absolute paths without spaces")
    trusted_source(Path(__file__).absolute())
    source = trusted_source(Path(__file__).absolute().with_name("run-qa-worker.py"))
    unit_source = trusted_source(Path(__file__).absolute().with_name("qa-worker.service"))
    # Execute verified source, never an unchecked sibling __pycache__ entry.
    module = types.ModuleType("qa_worker_runner")
    exec(compile(source.read_text(), str(source), "exec"), module.__dict__)
    module.require_idle()
    private = module.root_path(args.private_root)
    if not private.is_dir() or private.stat().st_gid != identity.pw_gid or (
        private.stat().st_mode & 0o777
    ) != 0o750:
        raise ValueError("Private root must already be root:runtime-group0750")
    for protected in (args.factory_root, args.workspace_root, args.artifact_root,
                      args.agent_run_root, identity.pw_dir):
        a, b = private.resolve(), Path(protected).resolve()
        if a == b or a in b.parents or b in a.parents:
            raise ValueError("Private credentials must be separate from runtime roots")
    agent_root = Path(args.agent_run_root)
    for exposed in (args.factory_root, args.workspace_root, args.artifact_root):
        other = Path(exposed)
        if agent_root == other or agent_root in other.parents or other in agent_root.parents:
            raise ValueError("Agent run configuration must be outside checkout/workspaces/evidence")
    for required in (args.credential_tool, args.browser_env,
                     Path(args.credential_tool).with_name("private_tls.py")):
        module.root_file(required)
    if not (Path(args.factory_root) / "src/worker/reusable-worker-main.ts").is_file():
        raise ValueError("Prepared factory checkout is required")
    module.runtime_tools(args.tool_bin)
    result = subprocess.run(["/usr/bin/systemctl", "is-active", "product-factory-qa.service"],
                            capture_output=True, text=True)
    if result.stdout.strip() not in ("inactive", "failed", "unknown"):
        raise ValueError("Refusing to replace an active worker service")
    prefix = Path("/opt/product-factory-qa/service")
    directory = Path("/etc/product-factory-qa")
    for target in (prefix, directory):
        if not target.exists():
            module.root_path(target.parent)
            target.mkdir(mode=0o755)
            target.chmod(0o755)
        module.root_path(target)
    config.update({
        "uid": identity.pw_uid, "gid": identity.pw_gid, "home": identity.pw_dir,
        "runtime_env": str(private / "runtime.env"),
        "codex_dir": str(private / "codex"), "github_dir": str(private / "github"),
        "ca": str(Path(args.tls_dir) / "ca.cert.pem"),
        "state": "/run/product-factory-qa",
    })
    runner = prefix / "run-qa-worker.py"
    config_path = directory / "service.json"
    unit_path = Path("/etc/systemd/system/product-factory-qa.service")
    module.root_path(unit_path.parent)
    unit = unit_source.read_text()
    for key, value in {
        "USER": args.user, "GROUP": group.gr_name,
        "FACTORY_ROOT": args.factory_root, "RUNNER": str(runner), "CONFIG": str(config_path),
    }.items():
        unit = unit.replace("@" + key + "@", value)
    artifacts = (
        (runner, source.read_text(), 0o755),
        (config_path, json.dumps(config, indent=2) + "\n", 0o644),
        (unit_path, unit, 0o644),
    )
    app_unit = Path("/etc/systemd/system/product-factory-qa-apps.service")
    result = subprocess.run(["/usr/bin/systemctl", "is-active", app_unit.name],
                            capture_output=True, text=True)
    if result.stdout.strip() not in ("inactive", "failed", "unknown"):
        raise ValueError("Refusing to replace an active app runtime")
    if args.qa_app_runtime:
        subprocess.run(["/usr/bin/docker", "info"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # Native agents must never receive Docker daemon access.
        docker_socket = Path("/var/run/docker.sock").stat()
        if not stat.S_ISSOCK(docker_socket.st_mode) or docker_socket.st_uid != 0 or (
            docker_socket.st_mode & 0o006
        ) or identity.pw_gid == docker_socket.st_gid or (
            docker_socket.st_gid in os.getgrouplist(args.user, identity.pw_gid)
        ):
            raise ValueError("Worker identity must not have Docker socket access")
        app_source = trusted_source(source.with_name("qa-app-runtime.ts"))
        deployment_source = trusted_source(source.with_name("qa-deployments.ts"))
        command_source = trusted_source(source.with_name("qa-app-command.ts"))
        app_template = trusted_source(source.with_name("qa-app-runtime.service"))
        vendor = module.root_path(Path(args.qa_app_packages))
        package_artifacts = []
        for name, version in (("dotenv", "17.3.1"), ("valibot", "1.5.0")):
            package = module.root_path(vendor / name)
            metadata = json.loads(module.root_file(package / "package.json").read_text())
            if metadata.get("version") != version:
                raise ValueError("Pinned root-managed app packages required")
            destination = prefix / "node_modules" / name
            for parent in (prefix / "node_modules", destination):
                parent.mkdir(mode=0o755, exist_ok=True)
                module.root_path(parent)
                parent.chmod(0o755)
            for item in sorted(package.rglob("*")):
                module.root_path(item)
                target = destination / item.relative_to(package)
                if item.is_dir():
                    target.mkdir(mode=0o755, parents=True, exist_ok=True)
                    module.root_path(target)
                    target.chmod(0o755)
                elif item.is_file():
                    target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                    module.root_path(target.parent)
                    target.parent.chmod(0o755)
                    package_artifacts.append((target, item.read_text(), 0o644))
                else:
                    raise ValueError("Unsupported app package entry")
        app_config_path = directory / "apps.json"
        app_config = {
            "uid": identity.pw_uid, "gid": identity.pw_gid,
            "workspaceRoot": args.workspace_root, "baseRoot": "/etc/factory-private/qa-env",
            "stateRoot": "/var/lib/product-factory-qa-apps", "socket": "/run/product-factory-qa-apps.sock",
        }
        if args.qa_deployments:
            app_config["deploymentConfigPath"] = "/etc/factory-private/deployment-metadata/deployments.json"
        app_text = app_template.read_text()
        for key, value in {"NODE": str(Path(args.tool_bin) / "node"),
                           "APP_RUNTIME": str(prefix / "qa-app-runtime.ts"),
                           "APP_CONFIG": str(app_config_path)}.items():
            app_text = app_text.replace("@" + key + "@", value)
        unit = unit.replace("@APP_DEPENDENCY@", "Requires=" + app_unit.name + "\nAfter=" + app_unit.name)
        artifacts = (
            (runner, source.read_text(), 0o755),
            (config_path, json.dumps(config, indent=2) + "\n", 0o644),
            (unit_path, unit, 0o644),
            (prefix / "qa-app-runtime.ts", app_source.read_text(), 0o644),
            (prefix / "qa-deployments.ts", deployment_source.read_text(), 0o644),
            (prefix / "qa-app-command.ts", command_source.read_text(), 0o644),
            (app_config_path, json.dumps(app_config, indent=2) + "\n", 0o600),
            (app_unit, app_text, 0o644),
            *package_artifacts,
        )
    else:
        unit = unit.replace("@APP_DEPENDENCY@", "")
        artifacts = (artifacts[0], artifacts[1], (unit_path, unit, 0o644))
    def activate():
        subprocess.run(["/usr/bin/systemctl", "daemon-reload"], check=True)
        if args.enable:
            subprocess.run(["/usr/bin/systemctl", "enable", "product-factory-qa.service"], check=True)
    publish(module, artifacts, prefix / "installation-pending", activate)
    print("Worker service installed; not started. Read --help before first start/recovery.")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("QA worker service installation failed; inspect idle-host prerequisites.", file=sys.stderr)
        sys.exit(1)
