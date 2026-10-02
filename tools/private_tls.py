#!/usr/bin/env python3
"""Operator-local private TLS; no transport, service management, or AWS calls.

Run --help and each subcommand's --help. Private directories must already exist,
be owned by the invoking user, mode 0700, and be outside repositories/workspaces.
OpenSSL must support verify -verify_hostname. Keys are unencrypted filesystem
secrets: protect/back up the operator directory, never upload the CA key.
"""

import argparse
import contextlib
import hashlib
import json
import os
import pwd
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid


class Refused(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refused(code)


def openssl(*args):
    # Never forward OpenSSL diagnostics: they can include paths/configuration.
    try:
        result = subprocess.run(
            ["openssl", *map(str, args)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=60,
            check=False,
            env={**os.environ, "OPENSSL_CONF": os.devnull},
        )
    except (OSError, subprocess.TimeoutExpired):
        raise Refused("openssl-unavailable-or-timeout") from None
    require(result.returncode == 0, "openssl-validation-failed")
    return result.stdout


def safe_path(value):
    path = Path(value)
    require(path.is_absolute() and str(path) == value, "absolute-normalized-path-required")
    require(".." not in path.parts and "." not in path.parts, "unsafe-path")
    # Check every existing component, not just the final filename.
    for part in [*reversed(path.parents), path]:
        if part.exists() or part.is_symlink():
            require(not part.is_symlink(), "symlink-path")
            if part != path:
                require(part.is_dir(), "non-directory-parent")
                mode = part.stat().st_mode
                require(not mode & 0o022 or mode & stat.S_ISVTX, "writable-parent")
    return path


def outside_workspace(path):
    root = Path(__file__).resolve().parents[1]
    require(path != root and root not in path.parents, "workspace-path")
    for part in [path, *path.parents]:
        require(not (part / ".git").exists() and not (part / ".git").is_symlink(),
                "repository-path")
        require(
            part.name.lower() not in {
                ".delta", "workspaces", "workspace", "evidence", "artifacts",
            },
            "workspace-or-evidence-path",
        )


def private_dir(value):
    path = safe_path(value)
    outside_workspace(path)
    require(path.is_dir(), "private-directory-must-exist")
    info = path.stat()
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700,
            "private-directory-owner-or-mode")
    return path


def private_file(path):
    safe_path(str(path))
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "private-file-type")
    require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600,
            "private-file-owner-or-mode")
    require(info.st_size <= 65536, "private-file-too-large")
    return path


def write_private(path, data):
    # O_EXCL prevents silently overwriting a secret or following a final symlink.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data.encode() if isinstance(data, str) else data)


@contextlib.contextmanager
def stage(parent):
    directory = Path(tempfile.mkdtemp(prefix=".tls-stage-", dir=parent))
    try:
        yield directory
    finally:
        if directory.exists():
            shutil.rmtree(directory)


def hostname(value):
    require(
        len(value) <= 253 and "." in value and all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in value.split(".")
        ) and not re.fullmatch(r"[0-9.]+", value),
        "dns-hostname-required",
    )
    return value


def days(value):
    require(1 <= value <= 365, "leaf-days-must-be-1-to-365")
    return value


def matching(cert, key):
    public_cert = openssl("x509", "-in", cert, "-pubkey", "-noout")
    public_key = openssl("pkey", "-in", key, "-pubout")
    require(public_cert == public_key, "certificate-key-mismatch")


def public_cert_only(cert):
    require(re.fullmatch(
        rb"\s*-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+"
        rb"-----END CERTIFICATE-----\s*", cert.read_bytes()
    ), "single-public-certificate-required")


def ca_check(cert, seconds=0):
    public_cert_only(cert)
    openssl("x509", "-in", cert, "-checkend", seconds, "-noout")
    text = openssl("x509", "-in", cert, "-text", "-noout")
    require(b"CA:TRUE" in text, "ca-certificate-required")
    openssl("verify", "-CAfile", cert, cert)


def leaf_check(bundle, host, seconds=0):
    cert = private_file(bundle / "server.cert.pem")
    key = private_file(bundle / "server.key.pem")
    ca = private_file(bundle / "ca.cert.pem")
    ca_check(ca, seconds)
    public_cert_only(cert)
    extensions = openssl("x509", "-in", cert, "-noout", "-ext", "basicConstraints,keyUsage")
    require(
        b"CA:FALSE" in extensions and b"CA:TRUE" not in extensions
        and b"Certificate Sign" not in extensions and b"CRL Sign" not in extensions,
        "server-must-not-be-a-signing-ca",
    )
    require(re.fullmatch(
        rb"\s*-----BEGIN (RSA )?PRIVATE KEY-----\s+[A-Za-z0-9+/=\s]+"
        rb"-----END (RSA )?PRIVATE KEY-----\s*", key.read_bytes()
    ), "single-server-private-key-required")
    matching(cert, key)
    require(openssl("x509", "-in", cert, "-pubkey", "-noout") !=
            openssl("x509", "-in", ca, "-pubkey", "-noout"),
            "server-must-not-reuse-ca-signing-key")
    openssl("x509", "-in", cert, "-checkend", seconds, "-noout")
    # The issued leaf must contain the actual DNS SAN, not a CN-only fallback.
    text = openssl("x509", "-in", cert, "-text", "-noout").decode("ascii")
    require(f"DNS:{host}" in re.findall(r"DNS:[a-zA-Z0-9.*-]+", text), "dns-san-mismatch")
    openssl("verify", "-purpose", "sslserver", "-verify_hostname", host,
            "-CAfile", ca, cert)


def init_ca(args):
    parent = private_dir(args.private_dir)
    destination = parent / "ca"
    require(not destination.exists() and not destination.is_symlink(), "ca-already-exists")
    with stage(parent) as work:
        config = work / "ca.cnf"
        write_private(config, """[req]
prompt=no
distinguished_name=dn
x509_extensions=ca
[dn]
CN=Factory private CA
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
""")
        openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072",
                "-out", work / "ca.key.pem")
        openssl("req", "-new", "-x509", "-sha256", "-days", "3650",
                "-key", work / "ca.key.pem", "-config", config,
                "-out", work / "ca.cert.pem")
        for name in ("ca.key.pem", "ca.cert.pem"):
            os.chmod(work / name, 0o600)
            private_file(work / name)
        matching(work / "ca.cert.pem", work / "ca.key.pem")
        ca_check(work / "ca.cert.pem")
        config.unlink()
        os.rename(work, destination)
    print("CA created locally. Deliver ca/ca.cert.pem only; NEVER deliver ca/ca.key.pem.")


def renew(args):
    parent = private_dir(args.private_dir)
    ca = private_dir(str(parent / "ca"))
    ca_cert = private_file(ca / "ca.cert.pem")
    ca_key = private_file(ca / "ca.key.pem")
    validity = days(args.days)
    ca_check(ca_cert, validity * 86400)
    matching(ca_cert, ca_key)
    versions = parent / "versions"
    if not versions.exists():
        versions.mkdir(mode=0o700)
    private_dir(str(versions))
    version = "leaf-" + uuid.uuid4().hex
    with stage(versions) as work:
        config = work / "leaf.cnf"
        write_private(config, f"""[req]
prompt=no
distinguished_name=dn
req_extensions=leaf
[dn]
CN={args.hostname}
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:{args.hostname}
subjectKeyIdentifier=hash
""")
        openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072",
                "-out", work / "server.key.pem")
        openssl("req", "-new", "-sha256", "-key", work / "server.key.pem",
                "-config", config, "-out", work / "leaf.csr")
        # Random serial: no mutable CA serial file and no signing-key copy.
        openssl("x509", "-req", "-sha256", "-days", validity,
                "-in", work / "leaf.csr", "-CA", ca_cert, "-CAkey", ca_key,
                "-set_serial", "0x" + os.urandom(16).hex(),
                "-extfile", config, "-extensions", "leaf",
                "-out", work / "server.cert.pem")
        write_private(work / "ca.cert.pem", ca_cert.read_bytes())
        for name in ("server.key.pem", "server.cert.pem"):
            os.chmod(work / name, 0o600)
        leaf_check(work, args.hostname)
        config.unlink()
        (work / "leaf.csr").unlink()
        os.rename(work, versions / version)
    print(json.dumps({"status": "issued", "version": version, "hostname": args.hostname,
                      "days": validity, "trust": "existing-ca", "installed": False}))


def bundle(args):
    directory = private_dir(args.bundle)
    require(re.fullmatch(r"leaf-[a-f0-9]{32}", directory.name), "leaf-version-name-required")
    require({p.name for p in directory.iterdir()} ==
            {"server.key.pem", "server.cert.pem", "ca.cert.pem"}, "unexpected-bundle-files")
    leaf_check(directory, args.hostname, args.min_valid_days * 86400)
    return directory


def manifest(args):
    directory = bundle(args)
    target = "/etc/factory/tls/" + directory.name
    print(json.dumps({
        "hostname": args.hostname,
        "coordinator": {
            "mounts_conf_line": f"{target} /etc/factory/tls ro",
            "runtime_env_lines": [
                "FACTORY_WORKER_TLS_CERT_PATH=/etc/factory/tls/server.cert.pem",
                "FACTORY_WORKER_TLS_KEY_PATH=/etc/factory/tls/server.key.pem",
            ],
            "additional_required_settings": [
                "FACTORY_WORKER_HTTPS_PORT=<approved-port>",
                "FACTORY_WORKER_HTTPS_BIND_IP=<Terraform-coordinator-private-IPv4>",
            ],
            "directory_owner_mode": "root:1000 750",
            "file_owner_mode": "root:1000 640",
        },
        "worker": {
            "deliver_public_file_only": "ca.cert.pem",
            "runtime_env_line": "NODE_EXTRA_CA_CERTS=/etc/factory/tls/ca.cert.pem",
            "coordinator_url": f"https://{args.hostname}:<approved-port>",
            "directory_owner_mode": "root:root 755",
            "file_owner_mode": "root:root 644",
        },
        "manual_actions": [
            "Deliver leaf bundle via approved private transport, never SSM command text.",
            "Never transport ca/ca.key.pem; never place secrets in Git, Terraform or images.",
            "Run install-coordinator locally as root on coordinator with private bundle.",
            "Install only public CA on worker with install-worker and pinned SHA256.",
            "Review/update root-managed runtime.env and mounts.conf; no wildcard host bind.",
            "Recreate coordinator container via existing deploy workflow; restart worker.",
            "Verify private DNS, trusted TLS and health; retain old bundle/config for rollback.",
        ],
        "renewal": "Manual only. New version does not replace old assets or restart services.",
    }, indent=2))


def runtime_identity(value):
    if value is None:
        return None
    try:
        user = pwd.getpwuid(int(value)) if value.isdigit() else pwd.getpwnam(value)
        require(user.pw_uid != 0, "worker-runtime-user-must-be-nonroot")
        return user.pw_uid, set(os.getgrouplist(user.pw_name, user.pw_gid))
    except (KeyError, ValueError, OSError):
        raise Refused("worker-runtime-user-unavailable") from None


def traversable(info, identity):
    mode = stat.S_IMODE(info.st_mode)
    if identity is None:
        return bool(mode & 0o001)
    uid, groups = identity
    if info.st_uid == uid:
        return bool(mode & 0o100)
    if info.st_gid in groups:
        return bool(mode & 0o010)
    return bool(mode & 0o001)


def host_tls_dir(worker=False, identity=None):
    require(os.geteuid() == 0 and sys.platform.startswith("linux"), "linux-root-required")
    for value in ("/etc/factory", "/etc/factory/tls"):
        path = safe_path(value)
        if not path.exists():
            path.mkdir(mode=0o755 if worker else 0o750)
            os.chown(path, 0, 0 if worker else 1000)
            os.chmod(path, 0o755 if worker else 0o750)
        info = path.stat()
        require(path.is_dir() and info.st_uid == 0 and
                not stat.S_IMODE(info.st_mode) & 0o022, "host-directory-owner-or-mode")
        if worker:
            require(traversable(info, identity), "worker-public-ca-parent-unreadable")
    tls = Path("/etc/factory/tls")
    info = tls.stat()
    require((stat.S_IMODE(info.st_mode) in (0o750, 0o755) and
             traversable(info, identity)) if worker else
            (info.st_gid == 1000 and stat.S_IMODE(info.st_mode) in (0o550, 0o750)),
            "host-tls-directory-permissions")
    return tls


def install_coordinator(args):
    directory = bundle(args)
    tls = host_tls_dir()
    target = tls / directory.name
    require(not target.exists() and not target.is_symlink(), "host-version-already-exists")
    with stage(tls) as work:
        for name in ("server.key.pem", "server.cert.pem", "ca.cert.pem"):
            write_private(work / name, private_file(directory / name).read_bytes())
        leaf_check(work, args.hostname, args.min_valid_days * 86400)
        for path in work.iterdir():
            os.chown(path, 0, 1000)
            os.chmod(path, 0o640)
        os.chown(work, 0, 1000)
        os.chmod(work, 0o750)
        os.rename(work, target)
    print(json.dumps({"status": "installed", "installed_directory": str(target),
                      "restart_required": True}))


def install_worker(args):
    # Public CA still comes from an owner-only transport directory; pin bytes
    # out-of-band so an unrelated root certificate cannot silently become trusted.
    source = safe_path(args.ca_cert)
    private_dir(str(source.parent))
    data = private_file(source).read_bytes()
    require(re.fullmatch(r"[a-f0-9]{64}", args.sha256), "sha256-required")
    require(hashlib.sha256(data).hexdigest() == args.sha256, "ca-fingerprint-mismatch")
    require(b"PRIVATE KEY" not in data and
            data.count(b"-----BEGIN CERTIFICATE-----") == 1, "public-ca-only")
    ca_check(source)
    tls = host_tls_dir(worker=True, identity=runtime_identity(args.runtime_user))
    target = tls / "ca.cert.pem"
    if target.exists() or target.is_symlink():
        safe_path(str(target))
        info = target.stat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1,
                "host-ca-file-type")
        require(info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o644,
                "host-ca-file-permissions")
        require(target.read_bytes() == data, "ca-trust-change-requires-separate-review")
        print(json.dumps({"status": "unchanged", "installed_directory": str(tls),
                          "worker_ca_sha256": args.sha256}))
        return
    with stage(tls) as work:
        write_private(work / "ca.cert.pem", data)
        os.chown(work / "ca.cert.pem", 0, 0)
        os.chmod(work / "ca.cert.pem", 0o644)
        # Hard link publishes without replacing an existing target.
        os.link(work / "ca.cert.pem", target)
    print(json.dumps({"status": "installed", "installed_directory": str(tls),
                      "worker_ca_sha256": args.sha256,
                      "restart_required": True}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("init-ca", "renew"):
        command = commands.add_parser(name)
        command.add_argument("--private-dir", required=True,
                             help="Existing operator-local 0700 directory outside all worktrees")
        if name == "renew":
            command.add_argument("--days", type=int, default=90, help="Leaf validity, 1..365")
            command.add_argument("--hostname", default="coordinator.factory.internal")
    for name in ("inspect", "manifest", "install-coordinator"):
        command = commands.add_parser(name)
        command.add_argument("--bundle", required=True, help="Private versions/leaf-<32 hex> directory")
        command.add_argument("--hostname", default="coordinator.factory.internal")
        command.add_argument("--min-valid-days", type=int, default=1)
    command = commands.add_parser("install-worker")
    command.add_argument("--ca-cert", required=True, help="Only public CA PEM in private staging directory")
    command.add_argument("--sha256", required=True, help="Trusted SHA256 of CA PEM bytes, not a private key")
    command.add_argument("--runtime-user", help="Nonroot user/UID whose traversal of existing private parents must be verified")
    args = parser.parse_args()
    os.umask(0o077)
    if hasattr(args, "hostname"):
        hostname(args.hostname)
    if hasattr(args, "min_valid_days"):
        require(0 <= args.min_valid_days <= 365, "invalid-min-valid-days")
    actions = {
        "init-ca": init_ca, "renew": renew, "manifest": manifest,
        "install-coordinator": install_coordinator, "install-worker": install_worker,
    }
    if args.command == "inspect":
        directory = bundle(args)
        expiry = openssl("x509", "-in", directory / "server.cert.pem", "-enddate", "-noout")
        require(re.fullmatch(rb"notAfter=[A-Za-z0-9 :]+\s*", expiry), "invalid-expiry")
        print(json.dumps({"status": "valid", "hostname": args.hostname,
                          "expiry": expiry.decode().strip(),
                          "min_valid_days": args.min_valid_days,
                          "ca_sha256": hashlib.sha256(
                              (directory / "ca.cert.pem").read_bytes()).hexdigest()}))
    else:
        actions[args.command](args)


if __name__ == "__main__":
    try:
        main()
    except Refused as error:
        print(f"private-tls: {error}", file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, UnicodeError):
        print("private-tls: filesystem-or-input-failure", file=sys.stderr)
        sys.exit(1)
