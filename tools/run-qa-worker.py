#!/usr/bin/env python3
"""Host-only, one-attempt entrypoint; never interprets secret env as code."""

import argparse
import json
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import time

SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
INSTALLATION_PENDING = Path("/opt/product-factory-qa/service/installation-pending")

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


def sync(config, startup):
    startup["stage"] = "installation_checks"
    if os.geteuid() != 0:
        raise ValueError("Credential sync requires root")
    require_complete_installation()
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
    startup["stage"] = "browser_validation"
    browser = env_data(config["browser_env"], BROWSER_KEYS, exports=True)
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
    startup["stage"] = "tls_validation"
    root_file(config["ca"])
    startup["stage"] = "environment_installation"
    environment.update(pinned)
    if config.get("qa_app_runtime", False):
        environment["FACTORY_QA_APP_RUNTIME_SOCKET"] = "/run/product-factory-qa-apps.sock"
        environment["FACTORY_QA_APP_COMMAND_PATH"] = "/opt/product-factory-qa/service/qa-app-command.ts"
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
    startup["stage"] = "runtime_tools"
    runtime_tools(config["tool_bin"])
    startup["stage"] = "environment_loading"
    environment = json.loads(root_file(Path(config["state"]) / "runtime.json").read_text())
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


class StartupArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default error includes untrusted argument values.
        raise ValueError("Invalid startup arguments")


def main(args=None):
    started = time.monotonic()
    startup = {"phase": "startup", "stage": "arguments"}
    try:
        parser = StartupArgumentParser(description=__doc__)
        parser.add_argument("phase", choices=("sync", "run"))
        parser.add_argument("--config", required=True)
        args = parser.parse_args(args)
        startup.update(phase=args.phase, stage="configuration")
        config = json.loads(root_file(args.config).read_text())
        (sync if args.phase == "sync" else run)(config, startup)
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
