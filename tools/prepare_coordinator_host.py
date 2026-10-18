#!/usr/bin/env python3
"""Prepare private coordinator inputs; never deploy, drain, migrate or wipe data."""

import argparse
import fcntl
import json
import os
import platform
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def run(arguments, environment=None, timeout=30):
    try:
        result = subprocess.run(
            arguments, capture_output=True, text=True, timeout=timeout, env=environment
        )
    except (OSError, subprocess.TimeoutExpired):
        raise Refusal("host-command-unavailable")
    require(result.returncode == 0, "host-command-failed")
    return result.stdout


def regular_file(path, private=False):
    try:
        descriptor = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            require(
                stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                "configuration-file-type",
            )
            if private:
                require(
                    path.is_absolute() and path.resolve() == path
                    and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600,
                    "configuration-file-permissions",
                )
            require(info.st_size <= 1024 * 1024, "configuration-file-size")
            return stream.read(1024 * 1024 + 1)
    except OSError:
        raise Refusal("configuration-file-unavailable")


def resources(path):
    try:
        document = json.loads(regular_file(path))
        item = document["factory_runtime_resources"]["value"]
        require(isinstance(item, dict), "resource-metadata")
        patterns = {
            "account_id": r"[0-9]{12}",
            "region": r"[a-z]{2}(-gov)?-[a-z]+-[0-9]+",
            "coordinator_instance": r"i-[0-9a-f]{17}",
            "worker_instance": r"i-[0-9a-f]{17}",
            "worker_id": r"slot-1",
            "evidence_bucket": r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]",
        }
        for name, pattern in patterns.items():
            require(
                isinstance(item.get(name), str)
                and re.fullmatch(pattern, item[name]),
                "resource-metadata",
            )
        require(
            re.fullmatch(
                "arn:aws:kms:" + re.escape(item["region"]) + ":"
                + item["account_id"] + r":key/[a-zA-Z0-9-]+",
                item.get("bootstrap_kms_key_arn", ""),
            ),
            "resource-kms-key",
        )
        download_origin = item.get("evidence_download_origin")
        if download_origin is not None:
            require(isinstance(download_origin, str), "resource-evidence-download-origin")
            download = urlsplit(download_origin)
            require(
                re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]+)?", download_origin)
                and download.hostname
                and (download.port is None or 0 < download.port <= 65535)
                and not download.path and not download.query and not download.fragment
                and download.username is None and download.password is None
                # Match the runtime's canonical URL origin, including default-port removal.
                and download_origin == "https://" + download.hostname
                + ("" if download.port in (None, 443) else ":" + str(download.port)),
                "resource-evidence-download-origin",
            )
        origin = urlsplit(item["worker_origin"])
        require(
            origin.scheme == "https"
            and origin.hostname
            and origin.port == 3212
            and not origin.username
            and not origin.password
            and not origin.path
            and not origin.query
            and not origin.fragment
            and item["worker_origin"] == "https://" + origin.hostname + ":3212"
            and re.fullmatch(r"[a-z0-9.-]+", origin.hostname),
            "resource-worker-origin",
        )
        # Verify the selected address against the actual host before installation.
        import ipaddress
        address = ipaddress.IPv4Address(item["coordinator_private_ip"])
        require(
            any(address in ipaddress.IPv4Network(network)
                for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")),
            "resource-private-address",
        )
        return item, origin.hostname
    except (ValueError, TypeError, KeyError):
        raise Refusal("resource-metadata")


def atomic_private(path, contents):
    if path.exists() or path.is_symlink():
        regular_file(path, private=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".prepare-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(contents)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def private_directory(path):
    if not path.exists() and not path.is_symlink():
        path.mkdir(mode=0o700)
        sync_directory(path.parent)
    info = path.lstat()
    require(
        path.resolve() == path and stat.S_ISDIR(info.st_mode)
        and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700,
        "configuration-directory-permissions",
    )


def sync_directory(path):
    descriptor = os.open(str(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def recover_configuration(base):
    state = base / "deployment"
    private_directory(state)
    marker = state / "configuration-pending"
    record = json.loads(regular_file(marker, private=True))
    require(type(record.get("prior_pair")) is bool, "configuration-backup-metadata")
    backup = state / "configuration-backup"
    private_directory(backup)
    previous = {}
    for name in ("runtime.env", "mounts.conf"):
        if record["prior_pair"]:
            previous[name] = regular_file(backup / name, private=True)
        target = base / name
        if target.exists() or target.is_symlink():
            regular_file(target, private=True)
    for name in ("runtime.env", "mounts.conf"):
        target = base / name
        if record["prior_pair"]:
            atomic_private(target, previous[name])
        elif target.exists():
            target.unlink()
    sync_directory(base)
    marker.unlink()
    sync_directory(state)


def publish_configuration(base, environment, mounts):
    state = base / "deployment"
    private_directory(state)
    marker = state / "configuration-pending"
    require(not marker.exists() and not marker.is_symlink(), "configuration-recovery-required")
    previous = {}
    for name in ("runtime.env", "mounts.conf"):
        target = base / name
        if target.exists() or target.is_symlink():
            previous[name] = regular_file(target, private=True)
    require(len(previous) in (0, 2), "incomplete-existing-configuration")
    backup = state / "configuration-backup"
    private_directory(backup)
    for name, contents in previous.items():
        atomic_private(backup / name, contents)
    sync_directory(state)
    # Serve/deploy refuse this durable marker. A power loss cannot admit a mixed
    # env/mount pair; explicit recovery restores both old files before unblocking.
    atomic_private(marker, json.dumps({"prior_pair": bool(previous)}))
    try:
        atomic_private(base / "runtime.env", environment)
        atomic_private(base / "mounts.conf", mounts)
    except Exception:
        try:
            recover_configuration(base)
        except Exception:
            pass  # Keep the refusal marker when restoration is uncertain.
        raise
    marker.unlink()
    sync_directory(state)


def mount_configuration(base, tls):
    preserved = []
    current = base / "mounts.conf"
    if current.exists() or current.is_symlink():
        for line in regular_file(current, private=True).splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            pieces = line.split()
            require(len(pieces) == 3, "existing-mount-syntax")
            source, target, access = pieces
            require(
                all(re.fullmatch(r"/[a-zA-Z0-9_./-]+", path) for path in (source, target))
                and access in ("ro", "rw")
                and all(Path(path).is_absolute() and str(Path(path)) == path
                        and ".." not in Path(path).parts for path in (source, target)),
                "existing-mount-syntax",
            )
            if any(target == root or target.startswith(root + "/") for root in (
                "/home/node/.codex", "/home/node/.config/gh", "/etc/factory/tls",
            )):
                continue
            require(
                ((target == "/app/agents" or target.startswith("/app/agents/")) and access == "ro")
                or target == "/workspaces" or target.startswith("/workspaces/"),
                "existing-mount-destination",
            )
            require(Path(source).exists(), "existing-mount-source")
            preserved.append(" ".join(pieces) + "\n")
    return "".join(preserved) + (
        "/etc/factory/codex /home/node/.codex rw\n"
        "/etc/factory/github /home/node/.config/gh rw\n"
        + str(tls) + " /etc/factory/tls ro\n"
    )


def root_managed_tool(path):
    require(path.is_absolute() and path.resolve() == path, "credential-tool-path")
    for component in (path, *path.parents):
        info = component.lstat()
        require(
            info.st_uid == 0 and not stat.S_IMODE(info.st_mode) & 0o022,
            "credential-tool-permissions",
        )
    require(path.is_file(), "credential-tool-unavailable")


def docker_environment(text):
    result = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        name, separator, value = line.partition("=")
        require(
            separator and re.fullmatch(r"[A-Z][A-Z0-9_]*", name)
            and name not in result and "\x00" not in value,
            "runtime-env-syntax",
        )
        # Docker env-files do not unquote shell assignments.
        require(not value.startswith(("'", '"')), "runtime-env-quoted-value")
        require(
            not name.startswith("AWS_")
            and name not in ("NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED"),
            "runtime-env-unsafe-override",
        )
        result[name] = value
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--resources-json", required=True, type=Path,
        help="Nonsecret output of terraform -chdir=AWS output -json.",
    )
    parser.add_argument(
        "--image", required=True,
        help="Approved immutable image already pulled locally; used for AWS role preflight.",
    )
    parser.add_argument(
        "--plan", action="store_true",
        help="Validate metadata and describe paths only; no AWS, Docker, secrets or host writes.",
    )
    parser.add_argument(
        "--credential-tool", type=Path,
        default=Path("/opt/product-factory-credentials/factory_credentials.py"),
        help="Root-managed credential CLI with companion private_tls.py; never a runtime-writable checkout.",
    )
    parser.add_argument(
        "--recover-configuration", action="store_true",
        help="Restore a prior config pair after interrupted preparation; never restore a database or restart.",
    )
    args = parser.parse_args()
    require(not (args.plan and args.recover_configuration), "arguments")
    require(
        re.fullmatch(r"[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}", args.image),
        "immutable-image",
    )
    configuration, hostname = resources(args.resources_json)
    base = Path("/etc/factory")
    if args.plan:
        print(json.dumps({
            "status": "plan-only",
            "coordinator_instance": configuration["coordinator_instance"],
            "private_ip": configuration["coordinator_private_ip"],
            "worker_origin": configuration["worker_origin"],
            "runtime_env": str(base / "runtime.env"),
            "mounts": str(base / "mounts.conf"),
            "control_panel_env": str(base / "control-panel.env") + " (optional S3 object)",
            "image": args.image,
            "requires": "inactive coordinator, prepared volume, image-user AWS role access",
        }))
        return

    require(os.geteuid() == 0, "root-required")
    require(
        platform.system() == "Linux" and platform.machine() == "x86_64",
        "host-platform",
    )
    os_release_path = Path("/etc/os-release").resolve(strict=True)
    root_managed_tool(os_release_path)
    os_release = regular_file(os_release_path)
    require(
        re.search(r'^ID="?amzn"?$', os_release, re.M)
        and re.search(r'^VERSION_ID="?2023"?$', os_release, re.M),
        "host-os",
    )
    environment = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "HOME": "/root", "LANG": "C.UTF-8",
        "AWS_REGION": configuration["region"],
        "AWS_CONFIG_FILE": "/dev/null",
        "AWS_SHARED_CREDENTIALS_FILE": "/dev/null",
        "AWS_EC2_METADATA_DISABLED": "false",
        "AWS_EC2_METADATA_V1_DISABLED": "true",
    }
    lock_path = Path("/run/lock/factory-deployment.lock")
    require(not lock_path.is_symlink(), "deployment-lock")
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refusal("deployment-locked")
        service = run([
            "systemctl", "show", "factory-coordinator.service",
            "--property=ActiveState", "--value",
        ], environment).strip()
        require(service in ("inactive", "failed"), "coordinator-must-be-inactive")
        containers = run([
            "docker", "ps", "--filter", "name=^factory-coordinator$",
            "--format", "{{.Names}}",
        ], environment).strip()
        require(not containers, "coordinator-must-be-inactive")
        run(["systemctl", "is-active", "--quiet", "factory-host-prepare.service"], environment)
        regular_file(base / "host.env", private=True)
        info = base.lstat()
        require(
            stat.S_ISDIR(info.st_mode) and info.st_uid == 0
            and not stat.S_IMODE(info.st_mode) & 0o022 and base.resolve() == base,
            "factory-directory-permissions",
        )
        if args.recover_configuration:
            recover_configuration(base)
            print('{"status":"prior-configuration-restored-not-started"}')
            return
        pending = base / "deployment" / "configuration-pending"
        require(not pending.exists() and not pending.is_symlink(), "configuration-recovery-required")
        # Validate both old destinations before credential synchronization.
        existing = [path for path in (base / "runtime.env", base / "mounts.conf")
                    if path.exists() or path.is_symlink()]
        require(len(existing) in (0, 2), "incomplete-existing-configuration")
        for path in existing:
            regular_file(path, private=True)
        addresses = json.loads(run(["/usr/sbin/ip", "-4", "-j", "address", "show"], environment))
        require(
            any(address.get("local") == configuration["coordinator_private_ip"]
                for interface in addresses for address in interface.get("addr_info", [])),
            "coordinator-address-mismatch",
        )
        # Check the actual image's ordinary bridge/default SDK credential chain,
        # not just root's AWS CLI. Never output the returned credentials.
        run([
            "docker", "run", "--rm", "--pull=never", "--user", "1000:1000",
            "-e", "AWS_REGION=" + configuration["region"],
            "-e", "AWS_EC2_METADATA_V1_DISABLED=true", args.image,
            "node", "--input-type=module", "-e",
            'import {SSMClient} from "@aws-sdk/client-ssm";'
            'const client=new SSMClient({});'
            'try {const c=await client.config.credentials();'
            'if (!c.sessionToken || !c.expiration || c.expiration<=new Date()) process.exit(1);'
            '} catch {process.exit(1)} finally {client.destroy()}',
        ], environment, timeout=30)
        helper = args.credential_tool
        root_managed_tool(helper)
        root_managed_tool(helper.with_name("private_tls.py"))
        with tempfile.TemporaryDirectory(prefix=".prepare-", dir=base) as staging:
            staged_env = Path(staging) / "runtime.env"
            staged_panel = Path(staging) / "control-panel.env"
            receipt = json.loads(run([
                sys.executable, str(helper), "download",
                "--account-id", configuration["account_id"],
                "--region", configuration["region"], "--consumer", "coordinator",
                "--runtime-env", str(staged_env),
                "--codex-dir", str(base / "codex"), "--github-dir", str(base / "github"),
                "--runtime-user", "1000", "--tls-dir", str(base / "tls"),
                "--tls-hostname", hostname,
                "--control-panel-env", str(staged_panel),
            ], environment, timeout=180))
            settings = docker_environment(regular_file(staged_env, private=True))
            # Optional console: absent object means not configured (and any old copy goes).
            panel = None
            if receipt.get("control_panel_env") is not None:
                require(receipt["control_panel_env"] == str(staged_panel), "control-panel-receipt")
                panel = regular_file(staged_panel, private=True)
                tokens = [line.partition("=")[2] for line in panel.splitlines()
                          if line.startswith("FACTORY_CONTROL_PLANE_TOKEN=")]
                require(
                    len(tokens) == 1 and settings.get("FACTORY_CONTROL_PLANE_TOKEN") == tokens[0],
                    "control-panel-token-mismatch",
                )
        tls = Path(receipt["tls_directory"])
        require(
            tls.parent == base / "tls"
            and not tls.is_symlink() and tls.resolve() == tls and tls.is_dir(),
            "tls-install-receipt",
        )
        settings.pop("FACTORY_CODEX_NEW_CLOUD_EXECUTABLE", None)
        # deploy-host.sh owns the control-plane listener address (published to host loopback).
        settings.pop("FACTORY_CONTROL_PLANE_HOST", None)
        settings.pop("FACTORY_CONTROL_PLANE_PORT", None)
        settings.update({
            "FACTORY_EXECUTION_MODE": "codex-cloud-ec2",
            "FACTORY_CODEX_CLOUD_BACKEND": "codex-new-cloud",
            "FACTORY_QA_WORKER_ID": configuration["worker_id"],
            "FACTORY_QA_INSTANCE_ID": configuration["worker_instance"],
            "FACTORY_QA_WORKER_REGION": configuration["region"],
            "FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN": configuration["bootstrap_kms_key_arn"],
            "FACTORY_WORKER_TRANSPORT": "work-order",
            "FACTORY_WORKER_URL": configuration["worker_origin"],
            "FACTORY_WORKER_HTTPS_PORT": "3212",
            "FACTORY_WORKER_HTTPS_HOST": "0.0.0.0",
            "FACTORY_WORKER_HTTPS_BIND_IP": configuration["coordinator_private_ip"],
            "FACTORY_WORKER_TLS_CERT_PATH": "/etc/factory/tls/server.cert.pem",
            "FACTORY_WORKER_TLS_KEY_PATH": "/etc/factory/tls/server.key.pem",
            "FACTORY_QA_EVIDENCE_MODE": "s3",
            "FACTORY_QA_EVIDENCE_BUCKET": configuration["evidence_bucket"],
            "FACTORY_QA_EVIDENCE_REGION": configuration["region"],
            "CODEX_HOME": "/home/node/.codex",
            "GH_CONFIG_DIR": "/home/node/.config/gh",
            "AWS_REGION": configuration["region"],
            "AWS_EC2_METADATA_V1_DISABLED": "true",
            # Expired local Codex logins are replaced from this pinned owner's
            # codex/auth.json when a consumer wrote back a newer renewal.
            "FACTORY_CREDENTIALS_ACCOUNT_ID": configuration["account_id"],
        })
        # Delivery is opt-in metadata, never inherited from credential runtime.env.
        # Remove both keys on a disabled rerun to avoid a stale public origin.
        if configuration.get("evidence_download_origin") is not None:
            settings.update({
                "FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET": configuration["evidence_bucket"],
                "FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN": configuration["evidence_download_origin"],
            })
        else:
            settings.pop("FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET", None)
            settings.pop("FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN", None)
        require(
            settings.get("FACTORY_CODEX_CLOUD_ENVIRONMENT_ID")
            and settings.get("FACTORY_CODEX_CLOUD_BASE_BRANCH"),
            "cloud-environment-settings-required",
        )
        publish_configuration(
            base,
            "".join(name + "=" + value + "\n" for name, value in sorted(settings.items())),
            mount_configuration(base, tls),
        )
        panel_path = base / "control-panel.env"
        if panel is not None:
            atomic_private(panel_path, panel)
        elif panel_path.exists() or panel_path.is_symlink():
            panel_path.unlink()
            sync_directory(base)
    print(json.dumps({
        "status": "prepared-not-deployed", "worker_origin": configuration["worker_origin"],
        "control_panel": "configured" if panel is not None else "not-configured",
    }))


if __name__ == "__main__":
    try:
        main()
    except Refusal as error:
        print(json.dumps({"status": "refused", "reason": str(error)}), file=sys.stderr)
        sys.exit(1)
    except Exception:
        print('{"status":"refused","reason":"unexpected-preparation-failure"}', file=sys.stderr)
        sys.exit(1)
