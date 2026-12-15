#!/usr/bin/env python3
"""Host-only, one-attempt entrypoint; never interprets secret env as code."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import time

SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
SERVICE_ROOT = Path("/opt/product-factory-qa/service")
INSTALLATION_PENDING = SERVICE_ROOT / "installation-pending"
APP_SOCKET = "/run/product-factory-qa-apps.sock"
APP_SOCKET_DEADLINE_SECONDS = 60

# Container mode: the service runs one fresh container per boot from the
# installed image ID. The host keeps Docker, credentials and this service only.
DOCKER = "/usr/bin/docker"
DOCKER_ENV = {"PATH": "/usr/sbin:/usr/bin:/bin", "HOME": "/root", "LANG": "C.UTF-8",
              "DOCKER_CONFIG": "/nonexistent"}
RUNNER_CONTAINER = "product-factory-qa-runner"
CHECK_CONTAINER = "product-factory-qa-runner-check"
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
CANONICAL_PATH = re.compile(r"/[A-Za-z0-9_./-]+")
CONTAINER_MARKER_ENV = "FACTORY_QA_RUNNER_CONTAINER"
DOCKERENV = Path("/.dockerenv")
CONTAINER_FACTORY_ROOT = "/app"
CONTAINER_TOOL_BIN = "/usr/local/bin"
CONTAINER_BROWSER_ENV = "/usr/local/share/product-factory-qa/qa-browser.env"
CONTAINER_CHECK = "/app/tools/qa-runner-check.ts"
# The reviewed tools/qa-runner-seccomp.json; regenerate both together.
SECCOMP_SHA256 = "396b503aa66109570a0abf43635b40609eb503c4f1944cf61fb5aadbaf09ba64"
RM = "/usr/bin/rm"
MOUNTINFO = Path("/proc/self/mountinfo")
# The installer creates this root-owned marker; reset refuses any other directory.
SCRATCH_MARKER = ".product-factory-qa-scratch"
SCRATCH_LAYOUT = {
    "home": "home", "workspace_root": "workspaces",
    "artifact_root": "artifacts", "agent_run_root": "runs",
}

BROWSER_KEYS = {
    "PLAYWRIGHT_MCP_BROWSER", "PLAYWRIGHT_MCP_HEADLESS",
    "PLAYWRIGHT_MCP_SANDBOX", "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
    "PLAYWRIGHT_BROWSERS_PATH",
}
RUNTIME_KEYS = {
    "FACTORY_REUSABLE_WORKER_ID", "FACTORY_WORKER_HTTPS_ORIGIN",
    "FACTORY_QA_CLIENT_TARGET", "FACTORY_QA_BACKEND_TARGET",
    "FACTORY_QA_STAGING_WEB_URL", "FACTORY_QA_STAGING_API_URL",
    "FACTORY_QA_LOCAL_WEB_PORT", "FACTORY_QA_LOCAL_API_PORT",
    "FACTORY_QA_LOCAL_SIGNALING_PORT",
    "FACTORY_QA_EVIDENCE_MODE", "FACTORY_QA_EVIDENCE_BUCKET",
    "FACTORY_QA_EVIDENCE_REGION", "FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET",
    "FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN", "FACTORY_AGENT_RUN_TIMEOUT_MS",
    "FACTORY_GUIDANCE_S3_BUCKET", "FACTORY_GUIDANCE_S3_REGION",
    "FACTORY_GITHUB_ORGANIZATION",
    "PLAYWRIGHT_MCP_SECRETS_FILE",
}


def root_path(path):
    path = Path(path)
    for item in (path, *path.parents):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Configuration must be root-managed")
    return path


def root_file(path):
    path = root_path(path)
    if not path.is_file():
        raise ValueError("Configuration must be a regular file")
    return path


def runtime_tools(directory):
    directory = root_path(directory)
    if not directory.is_dir():
        raise ValueError("Runtime tools require a root-managed directory")
    root_file(directory.parent / "codex-package.json")
    # Keep the canonical package layout intact. Checking only the CLI or
    # code-mode host misses failures that occur on the first sandboxed shell.
    paths = [directory / name for name in ("node", "gh", "codex", "codex-code-mode-host")]
    paths += [directory.parent / member for member in ("codex-resources/bwrap", "codex-path/rg")]
    for path in paths:
        # Prepared node is a symlink into a root-owned versioned prefix. Check
        # every symlink hop's parent, then the resolved file and its ancestors.
        seen = set()
        while path.is_symlink():
            if path in seen:
                raise ValueError("Runtime tool symlink cycle")
            seen.add(path)
            root_path(path.parent)
            if path.lstat().st_uid != 0:
                raise ValueError("Runtime tool symlinks must be root-owned")
            target = Path(os.readlink(path))
            path = target if target.is_absolute() else path.parent / target
        resolved = root_file(path.resolve(strict=True))
        # Check the unresolved ancestors too: resolving must not hide a
        # writable directory or directory symlink on the execution path.
        root_path(path.parent)
        if not os.access(resolved, os.X_OK):
            raise ValueError("Prepared runtime tools are required")


def require_complete_installation():
    if INSTALLATION_PENDING.exists() or INSTALLATION_PENDING.is_symlink():
        raise ValueError("Installation is pending; idle-host operator recovery required")


def env_data(path, allowed, exports=False):
    values = {}
    for line in root_file(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if exports and line.startswith("export "):
            line = line[7:]
        name, separator, raw = line.partition("=")
        if not separator or name not in allowed or name in values:
            raise ValueError("Unsupported or duplicate runtime setting")
        # Quoting is data: no interpolation, execution, or multiline syntax.
        tokens = shlex.split(raw, comments=False)
        if len(tokens) > 1 or "\0" in raw:
            raise ValueError("Invalid runtime setting")
        values[name] = tokens[0] if tokens else ""
    return values


def require_idle():
    """Fail closed if a factory worker was launched outside this service."""
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            arguments = (entry / "cmdline").read_bytes().split(b"\0")
        except FileNotFoundError:
            continue
        if any(Path(os.fsdecode(argument)).name in {
            "reusable-worker-main.ts", "qa-worker-main.ts", "software-worker-main.ts",
            "qa-session-worker-main.ts",
        } for argument in arguments):
            raise ValueError("An existing factory worker is active")


def browser_settings(path):
    browser = env_data(path, BROWSER_KEYS, exports=True)
    if set(browser) != BROWSER_KEYS or any(
        browser.get(key) != value for key, value in {
            "PLAYWRIGHT_MCP_BROWSER": "chromium",
            "PLAYWRIGHT_MCP_HEADLESS": "true",
            "PLAYWRIGHT_MCP_SANDBOX": "true",
        }.items()
    ):
        raise ValueError("Worker browser preparation is incomplete")
    cache = Path(browser["PLAYWRIGHT_BROWSERS_PATH"])
    if not cache.is_absolute() or not cache.is_dir():
        raise ValueError("Worker browser cache must be an existing absolute directory")
    return browser


def container_mode(config):
    return "runner_image" in config


def canonical(value):
    if type(value) is not str or not CANONICAL_PATH.fullmatch(value) or (
        os.path.normpath(value) != value or ".." in Path(value).parts
    ):
        raise ValueError("Runner paths must be canonical and absolute")
    return value


def runner_identity(config):
    uid, gid = config["uid"], config["gid"]
    if type(uid) is not int or type(gid) is not int or uid <= 0 or gid <= 0:
        raise ValueError("Runner identity must be a nonroot numeric UID/GID")
    image = config["runner_image"]
    if type(image) is not str or not IMAGE_ID.fullmatch(image):
        raise ValueError("Runner image must be an installed image ID")
    return uid, gid, image


def runner_mounts(config, config_path):
    """Bind mounts at identical paths: the app helper and recovery see the same files."""
    secrets = Path(config["runtime_env"]).with_name("playwright-secrets.env")
    mounts = [
        (config_path, True), (str(SERVICE_ROOT), True), (config["state"], True),
        (config["tls_dir"], True), (config["codex_dir"], False),
        (config["github_dir"], False), (str(secrets), True),
    ]
    if config.get("qa_app_runtime", False):
        mounts.append((APP_SOCKET, False))
    mounts += [(config[key], False) for key in SCRATCH_LAYOUT]
    return [(canonical(path), readonly) for path, readonly in mounts]


def mount_option(config, path, readonly):
    option = f"type=bind,source={path},target={path}"
    if path == config["workspace_root"]:
        # The root app helper bind-mounts read-only .env files into workspaces
        # after the runner starts; receive them (and their EBUSY) like native.
        option += ",bind-propagation=rslave"
    return option + (",readonly" if readonly else "")


def confinement_options(config):
    """The runner's isolation, shared by the service, its self-check and E2E fixtures."""
    uid, gid, _ = runner_identity(config)
    return [
        "--pull", "never", "--user", f"{uid}:{gid}",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        # Docker's default profile plus the namespace syscalls that Codex's
        # bwrap and Chromium's sandbox need; see tools/qa-runner-seccomp.py.
        "--security-opt", "seccomp=" + canonical(config["seccomp_profile"]),
        # A no-op on AL2023 (no AppArmor); docker-default would deny bwrap mounts.
        "--security-opt", "apparmor=unconfined",
        # IMDSv2 hop limit 1, loopback app ports and the private coordinator name.
        "--network", "host",
        # The root app helper watches the agent's PID through host /proc.
        "--pid", "host",
        "--shm-size", "2g", "--ulimit", "core=0", "--log-driver", "none",
    ]


def runner_docker_command(config, config_path, command, check=False):
    _, _, image = runner_identity(config)
    argv = [
        DOCKER, "run", "--rm", "--name", CHECK_CONTAINER if check else RUNNER_CONTAINER,
        "--workdir", "/", *confinement_options(config),
        "--env", CONTAINER_MARKER_ENV + "=1",
    ]
    if check:
        argv += ["--tmpfs", "/var/tmp:rw,nosuid,nodev,mode=1777", "--env", "TMPDIR=/var/tmp"]
    else:
        for path, readonly in runner_mounts(config, config_path):
            argv += ["--mount", mount_option(config, path, readonly)]
    return argv + [image, *command]


def docker(*args, timeout=60):
    return subprocess.run([DOCKER, *args], env=DOCKER_ENV, check=True, timeout=timeout,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True).stdout


def require_runner_image(config):
    _, _, image = runner_identity(config)
    inspected = docker("image", "inspect", "--format", "{{.Id}} {{.Os}} {{.Architecture}}", image)
    if inspected.strip() != f"{image} linux amd64":
        raise ValueError("Installed runner image is missing or not linux/amd64")


def remove_runner_container(name=RUNNER_CONTAINER, timeout=60):
    """Remove only the named runner; tolerate a removal already in progress."""
    query = ("ps", "--all", "--quiet", "--no-trunc", "--filter", f"name=^/{name}$")
    deadline = time.monotonic() + timeout
    while True:
        remaining = docker(*query, timeout=max(1, deadline - time.monotonic())).split()
        if not remaining:
            return
        if time.monotonic() >= deadline:
            raise ValueError("Runner container could not be removed")
        for container in remaining:
            try:
                docker("rm", "--force", container, timeout=max(1, deadline - time.monotonic()))
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                pass  # e.g. Docker's --rm is already removing it; poll and retry.
        time.sleep(0.5)


def require_seccomp_profile(path):
    with root_file(path).open("rb") as stream:
        if hashlib.sha256(stream.read()).hexdigest() != SECCOMP_SHA256:
            raise ValueError("Runner seccomp profile is not the reviewed profile")


def require_runner_container():
    if os.environ.get(CONTAINER_MARKER_ENV) != "1" or not DOCKERENV.is_file():
        raise ValueError("Container installation must run inside its runner container")


def wait_for_app_socket(gid):
    """The helper recovers a crashed run before it listens; never race that cleanup."""
    path = Path(APP_SOCKET)
    deadline = time.monotonic() + APP_SOCKET_DEADLINE_SECONDS
    while True:
        try:
            info = path.lstat()
            break
        except FileNotFoundError:
            if time.monotonic() >= deadline:
                raise ValueError("Private app runtime readiness deadline exceeded")
            time.sleep(0.1)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or info.st_gid != gid or (
        info.st_mode & 0o777
    ) != 0o660:
        raise ValueError("Private app runtime socket is not ready")


def reset_scratch(config):
    """Return every runtime root to an empty, worker-owned directory."""
    scratch = root_path(canonical(config["scratch_root"]))
    info = scratch.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("Scratch root must be a directory")
    try:
        marker_info = (scratch / SCRATCH_MARKER).lstat()
    except FileNotFoundError:
        raise ValueError("Scratch root is not an installed runner scratch root") from None
    if not stat.S_ISREG(marker_info.st_mode) or marker_info.st_uid != 0:
        raise ValueError("Scratch root is not an installed runner scratch root")
    # rm --one-file-system only compares devices: a same-filesystem bind mount
    # inside the tree would be followed. Mounts do not survive a reboot, so any
    # mount here means something is wrong; never delete through it.
    for line in MOUNTINFO.read_text().splitlines():
        target = line.split()[4].encode().decode("unicode_escape")
        if target == str(scratch) or target.startswith(str(scratch) + "/"):
            raise ValueError("Scratch root contains a mount point")
    for key, name in SCRATCH_LAYOUT.items():
        if config[key] != str(scratch / name):
            raise ValueError("Runtime roots must use the installed scratch layout")
    private = Path(canonical(config["private_root"]))
    if private == scratch or scratch in private.parents or private in scratch.parents:
        raise ValueError("Scratch root must be separate from private credentials")
    expected = {SCRATCH_MARKER, *SCRATCH_LAYOUT.values()}
    entries = {entry.name: entry for entry in scratch.iterdir()}
    if set(entries) - expected:
        raise ValueError("Scratch root contains unexpected entries")
    for name in SCRATCH_LAYOUT.values():
        entry = scratch / name
        try:
            entry_info = entry.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(entry_info.st_mode):
            raise ValueError("Scratch roots must be real directories")
    for name in SCRATCH_LAYOUT.values():
        entry = scratch / name
        if entry.exists():
            # GNU rm walks arbitrarily deep trees without recursion, never follows
            # symlinks inside them and refuses to cross into another filesystem.
            # (Python 3.9's rmtree recurses per level: a deep tree would block
            # every later boot.)
            subprocess.run([RM, "-rf", "--one-file-system", "--", str(entry)], check=True,
                           env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, timeout=150,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL)
            if entry.exists() or entry.is_symlink():
                raise ValueError("Scratch root could not be emptied")
        entry.mkdir(mode=0o700)
        os.chown(entry, config["uid"], config["gid"])
        os.chmod(entry, 0o700)


def sync(config, startup):
    startup["stage"] = "installation_checks"
    if os.geteuid() != 0:
        raise ValueError("Credential sync requires root")
    require_complete_installation()
    container = container_mode(config)
    if container:
        # Tools, browsers and source come from the image, never from the host.
        startup["stage"] = "runner_image"
        require_runner_image(config)
    else:
        startup["stage"] = "runtime_tools"
        runtime_tools(config["tool_bin"])
    startup["stage"] = "idle_check"
    require_idle()
    startup["stage"] = "state_and_boot_fence"
    state = Path(config["state"])
    if not state.exists():
        root_path(state.parent)
        state.mkdir(mode=0o750)
    root_path(state)
    os.chown(state, 0, config["gid"])
    os.chmod(state, 0o750)
    guard = state / "attempted"
    if guard.exists() or guard.is_symlink():
        raise ValueError("This boot already attempted a lease; recovery required")
    if container:
        startup["stage"] = "stale_runner_removal"
        remove_runner_container()
        if config.get("qa_app_runtime", False):
            startup["stage"] = "app_runtime_recovery"
            wait_for_app_socket(config["gid"])
        # Nothing from an earlier boot survives: workspaces, HOME, caches,
        # evidence and session caches start empty. S3 checkpoints are authoritative.
        startup["stage"] = "scratch_reset"
        reset_scratch(config)
    clean = {
        "HOME": "/root", "PATH": SYSTEM_PATH,
        "AWS_REGION": config["region"], "AWS_DEFAULT_REGION": config["region"],
        "AWS_CONFIG_FILE": "/dev/null", "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
        "AWS_EC2_METADATA_DISABLED": "false", "AWS_EC2_METADATA_V1_DISABLED": "true",
        "LANG": "C.UTF-8",
    }
    startup["stage"] = "credential_tool_validation"
    root_file(Path(config["credential_tool"]).with_name("private_tls.py"))
    command = [
        "/usr/bin/python3", str(root_file(config["credential_tool"])), "download",
        "--account-id", config["account_id"], "--region", config["region"],
        "--consumer", "worker", "--runtime-env", config["runtime_env"],
        "--codex-dir", config["codex_dir"], "--github-dir", config["github_dir"],
        "--runtime-user", str(config["uid"]), "--tls-dir", config["tls_dir"],
        "--tls-ca-sha256", config["tls_ca_sha256"],
    ]
    if config.get("qa_envs_download", False):
        command.append("--qa-envs")
    if config.get("qa_deployments", False):
        command.append("--qa-deployments")
    # Credential failures are fatal; diagnostics may contain private data.
    startup["stage"] = "credential_download"
    subprocess.run(command, env=clean, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)
    startup["stage"] = "environment_validation"
    environment = env_data(config["runtime_env"], RUNTIME_KEYS)
    pinned = {
        "AWS_REGION": config["region"],
        "FACTORY_REUSABLE_WORKER_ID": config["worker_id"],
        "FACTORY_WORKER_HTTPS_ORIGIN": "https://coordinator.factory.internal:3212",
        "PLAYWRIGHT_MCP_SECRETS_FILE": str(Path(config["runtime_env"]).with_name("playwright-secrets.env")),
    }
    for key, value in pinned.items():
        if key in environment and environment[key] != value:
            raise ValueError("Runtime identity does not match installation")
    # Container mode validates the image's browser settings inside the runner.
    browser = {}
    if not container:
        startup["stage"] = "browser_validation"
        browser = browser_settings(config["browser_env"])
    startup["stage"] = "tls_validation"
    root_file(config["ca"])
    startup["stage"] = "environment_installation"
    environment.update(pinned)
    if config.get("qa_app_runtime", False):
        environment["FACTORY_QA_APP_RUNTIME_SOCKET"] = APP_SOCKET
        environment["FACTORY_QA_APP_COMMAND_PATH"] = str(SERVICE_ROOT / "qa-app-command.ts")
    if config.get("qa_deployments", False):
        environment["FACTORY_QA_DEPLOYMENTS_ENABLED"] = "1"
    environment.update(browser)
    environment.update({
        "HOME": config["home"], "USER": config["user"], "LOGNAME": config["user"],
        "PATH": config["tool_bin"] + ":/usr/bin:/bin", "LANG": "C.UTF-8", "CI": "1",
        "CODEX_HOME": config["codex_dir"], "GH_CONFIG_DIR": config["github_dir"],
        "NODE_EXTRA_CA_CERTS": config["ca"],
        "AWS_DEFAULT_REGION": config["region"],
        "AWS_CONFIG_FILE": "/dev/null", "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
        "AWS_EC2_METADATA_DISABLED": "false", "AWS_EC2_METADATA_V1_DISABLED": "true",
        # The supervisor writes a Codex-renewed login back to this pinned owner's
        # codex/auth.json (conditional, never older) before acknowledging cleanup.
        "FACTORY_CREDENTIALS_ACCOUNT_ID": config["account_id"],
        "FACTORY_QA_WORKSPACE_ROOT": config["workspace_root"],
        "FACTORY_QA_ARTIFACT_ROOT": config["artifact_root"],
        "FACTORY_AGENT_RUN_ROOT": config["agent_run_root"],
        # Reset inherited credential helpers, then scope gh to GitHub only.
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_COUNT": "2",
        "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "",
        "GIT_CONFIG_KEY_1": "credential.https://github.com.helper",
        "GIT_CONFIG_VALUE_1": "!" + config["tool_bin"] + "/gh auth git-credential",
    })
    output = state / "runtime.json"
    if output.exists() or output.is_symlink():
        root_file(output)
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o640)
    with os.fdopen(fd, "w") as stream:
        os.fchmod(stream.fileno(), 0o640)
        os.fchown(stream.fileno(), 0, config["gid"])
        json.dump(environment, stream)
        stream.flush()
        os.fsync(stream.fileno())
    startup["stage"] = "boot_fence_installation"
    # Fence retries BEFORE ExecStart can read a mailbox or perform any cleanup.
    # In warm mode this fences the single supervisor, not each invocation.
    with guard.open("x") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(Path("/proc/sys/kernel/random/boot_id").read_text())


def run(config, startup):
    startup["stage"] = "installation_checks"
    if os.geteuid() != config["uid"] or os.geteuid() == 0:
        raise ValueError("Runtime must use the configured nonroot identity")
    require_complete_installation()
    container = container_mode(config)
    if container:
        # Docker starts the runner with umask 0022; keep the unit's private default
        # for every file this phase, its checks and the supervisor create.
        os.umask(0o077)
        startup["stage"] = "runner_container"
        require_runner_container()
    startup["stage"] = "runtime_tools"
    runtime_tools(config["tool_bin"])
    startup["stage"] = "environment_loading"
    environment = json.loads(root_file(Path(config["state"]) / "runtime.json").read_text())
    if container:
        startup["stage"] = "browser_validation"
        environment.update(browser_settings(config["browser_env"]))
    if config.get("qa_app_runtime", False):
        startup["stage"] = "app_runtime_validation"
        path = Path(environment["FACTORY_QA_APP_RUNTIME_SOCKET"])
        deadline = time.monotonic() + 60
        while True:
            try:
                info = path.lstat()
                break
            except FileNotFoundError:
                if time.monotonic() >= deadline:
                    raise ValueError("Private app runtime readiness deadline exceeded")
                time.sleep(0.1)
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or info.st_gid != config["gid"] or (
            info.st_mode & 0o777
        ) != 0o660:
            raise ValueError("Private app runtime socket is not ready")
        root_file(environment["FACTORY_QA_APP_COMMAND_PATH"])
    startup["stage"] = "private_auth_validation"
    for key, filename in (("codex_dir", "auth.json"), ("codex_dir", "config.toml"),
                          ("github_dir", "hosts.yml")):
        directory = Path(config[key])
        directory_info = directory.lstat()
        if not stat.S_ISDIR(directory_info.st_mode) or directory_info.st_uid != config["uid"] or (
            directory_info.st_mode & 0o777
        ) != 0o700:
            raise ValueError("Authentication directory is not private")
        path = directory / filename
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != config["uid"] or (
            info.st_mode & 0o777
        ) != 0o600:
            raise ValueError("Private authentication installation is incomplete")
        with path.open("rb") as stream:
            if not stream.read(1):
                raise ValueError("Private authentication is empty")
    startup["stage"] = "tls_validation"
    with root_file(config["ca"]).open("rb") as stream:
        if not stream.read(1):
            raise ValueError("Trusted CA is empty")
    startup["stage"] = "browser_secrets_validation"
    secret_path = Path(config["runtime_env"]).with_name("playwright-secrets.env")
    if environment.get("PLAYWRIGHT_MCP_SECRETS_FILE") != str(secret_path):
        raise ValueError("Staging secrets do not match installation")
    if not secret_path.is_absolute():
        raise ValueError("Staging secrets require an explicit private path")
    info = secret_path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != config["uid"] or (
        info.st_mode & 0o777
    ) != 0o600:
        raise ValueError("Staging secrets must be private")
    for key in ("factory_root", "workspace_root", "artifact_root", "agent_run_root"):
        exposed = Path(config[key]).resolve()
        if secret_path.resolve() == exposed or exposed in secret_path.resolve().parents:
            raise ValueError("Staging secrets must be outside runtime outputs")
    with secret_path.open("rb") as stream:
        if not stream.read(1):
            raise ValueError("Staging secrets are empty")
    # Validate installed authentication as the actual runtime UID, never root.
    # Status is not proof of per-repository scopes; clone still owns that check.
    for stage, command in (
        ("github_auth_status", [config["tool_bin"] + "/gh", "auth", "status", "--hostname", "github.com"]),
        ("codex_login_status", [config["tool_bin"] + "/codex", "login", "status"]),
    ):
        startup["stage"] = stage
        subprocess.run(command, env=environment, cwd="/", check=True, timeout=20,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL)
    startup["stage"] = "runtime_directory_validation"
    for directory in ("workspace_root", "artifact_root", "agent_run_root"):
        path = Path(config[directory])
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != config["uid"] or info.st_mode & 0o077:
            raise ValueError("Runtime roots must be private and worker-owned")
    startup["stage"] = "supervisor_exec"
    os.chdir(config["factory_root"])
    os.execve(config["tool_bin"] + "/node",
              [config["tool_bin"] + "/node", "src/worker/reusable-worker-main.ts"], environment)


def launch(config, startup, config_path):
    """Host root: replace this process with the attached, confined runner container."""
    startup["stage"] = "installation_checks"
    if os.geteuid() != 0 or not container_mode(config):
        raise ValueError("Container launch requires root and a container installation")
    require_complete_installation()
    startup["stage"] = "boot_fence"
    # Only this boot's completed sync may start a runner.
    state = Path(config["state"])
    guard, environment = state / "attempted", state / "runtime.json"
    if not guard.is_file() or not environment.is_file():
        raise ValueError("Runner launch requires this boot's sync")
    root_file(environment)
    if root_file(guard).read_text().strip() != Path(
        "/proc/sys/kernel/random/boot_id"
    ).read_text().strip():
        raise ValueError("Runner launch requires this boot's sync")
    startup["stage"] = "runner_image"
    require_runner_image(config)
    require_seccomp_profile(config["seccomp_profile"])
    if config.get("qa_app_runtime", False):
        startup["stage"] = "app_runtime_validation"
        wait_for_app_socket(config["gid"])
    startup["stage"] = "runner_exec"
    argv = runner_docker_command(config, config_path, [
        "/usr/bin/python3", "-I", str(SERVICE_ROOT / "run-qa-worker.py"),
        "run", "--config", config_path,
    ])
    # Never inherit DOCKER_HOST, a root Docker config or credential helpers.
    os.execve(DOCKER, argv, DOCKER_ENV)


def teardown(config, startup):
    """Host root: always remove the runner, including after a failed or killed start."""
    startup["stage"] = "installation_checks"
    if os.geteuid() != 0 or not container_mode(config):
        raise ValueError("Container teardown requires root and a container installation")
    startup["stage"] = "runner_removal"
    # Stay inside systemd's per-command TimeoutStopSec=30.
    remove_runner_container(timeout=20)


def check(config, startup, config_path):
    """Host root: prove the installed image's sandboxes under production confinement."""
    startup["stage"] = "installation_checks"
    if os.geteuid() != 0 or not container_mode(config):
        raise ValueError("Runner check requires root and a container installation")
    require_complete_installation()
    startup["stage"] = "idle_check"
    require_idle()
    startup["stage"] = "runner_image"
    require_runner_image(config)
    require_seccomp_profile(config["seccomp_profile"])
    remove_runner_container(CHECK_CONTAINER)
    startup["stage"] = "runner_check"
    argv = runner_docker_command(config, config_path,
                                 [CONTAINER_TOOL_BIN + "/node", CONTAINER_CHECK], check=True)
    # The receipt names checks only; it never contains credentials.
    result = subprocess.run(argv, env=DOCKER_ENV, check=True, timeout=600,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True)
    receipt = json.loads(result.stdout)
    if type(receipt) is not dict or receipt.get("ok") is not True:
        raise ValueError("Runner check did not pass")
    print(json.dumps(receipt, sort_keys=True))


class StartupArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default error includes untrusted argument values.
        raise ValueError("Invalid startup arguments")


def main(args=None):
    started = time.monotonic()
    startup = {"phase": "startup", "stage": "arguments"}
    try:
        parser = StartupArgumentParser(description=__doc__)
        parser.add_argument("phase", choices=("sync", "run", "launch", "teardown", "check"))
        parser.add_argument("--config", required=True)
        args = parser.parse_args(args)
        startup.update(phase=args.phase, stage="configuration")
        config = json.loads(root_file(args.config).read_text())
        if args.phase in ("launch", "check"):
            {"launch": launch, "check": check}[args.phase](config, startup, args.config)
        else:
            {"sync": sync, "run": run, "teardown": teardown}[args.phase](config, startup)
    except Exception as error:
        # Never format exception text, command arguments, output, or environment.
        reason = next((kind.__name__ for kind in (
            subprocess.TimeoutExpired, subprocess.CalledProcessError,
            json.JSONDecodeError, UnicodeError, ValueError, KeyError, TypeError,
            OSError,
        ) if isinstance(error, kind)), "Exception")
        detail = ""
        if isinstance(error, subprocess.TimeoutExpired):
            detail = " timeout=true"
        elif isinstance(error, subprocess.CalledProcessError) and type(error.returncode) is int:
            detail = f" returncode={error.returncode}"
        print(
            f"QA worker startup failed phase={startup['phase']} stage={startup['stage']} "
            f"error={reason}{detail} elapsed_seconds={time.monotonic() - started:.3f}; "
            "no lease cleanup or stop was acknowledged.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
