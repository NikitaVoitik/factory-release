#!/usr/bin/env python3
"""Host-only private S3 credentials. Use --help; never run under shell tracing.

codex/auth.json in S3 is the single source of truth and holds the freshest login.
The Mac is the bootstrap publisher: run real `codex login` with its file credential
store, then publish that private auth.json; it is the only path for other objects
and for a new login. Only the official Codex CLI renews its cache (rotating the
refresh token); nothing here or in Factory implements OAuth refresh. Worker
downloads accept an expired access token that has a refresh token: the first
Codex call renews it in place. Consumers write back renewals (src/codex-auth-
sync.ts) only if they are valid same-account logins with >60s left whose access
token expires later than the stored object, with If-Match on the ETag read, so
concurrent writers never regress it. The QA worker supervisor does so after each
invocation. The coordinator adopts a newer stored login and, when both are
expired, renews through its Codex CLI and writes back. Rotation still means a
consumer renewing from a superseded copy can invalidate the chain. On rejected
auth, stop affected consumers, log in again on the Mac, republish, restart them.
There is no promise of indefinitely reusable auth. Runtime env files are Docker
env-file syntax, not shell scripts.
GitHub validation is syntactic only; a silent consumer CLI/API readiness check
must establish that the token is authorized before the runtime enters service.

Workers also require an operator-curated worker/codex-config.toml profile defining
agentmail; do not copy the entire Mac Codex config. Structured QA owns playwright
overrides. Codex CLI owns TOML/MCP validation; this tool only bounds UTF-8 payloads.
Publish it and worker/playwright-secrets.env using explicit private --source files
outside source/workspace/evidence/Git directories. The latter is dotenv data with
exactly PRODUCT_STAGING_QA_EMAIL and PRODUCT_STAGING_QA_PASSWORD, never shell code.
Workers install it beside runtime.env; no manual secrets-file path is required.

qa-env/REPOSITORY.env files are operator-maintained product dotenv files. Optional
worker --qa-envs and standalone download-qa-env install them root:root0600
under /etc/factory-private/qa-env (root:root0700). It is never sourced, merged into
the worker environment, or copied into a checkout. Worker --qa-envs also installs
the already-downloaded github/token there as github-packages.token (root:root0600;
needs read:packages) for the root QA app helper's per-run npm auth to private
the organization's GitHub Packages; there is no extra S3 object. This protects the local
file; the shared EC2 role is not an isolation boundary against agents fetching S3.
operator-env/factory.env is a backup only; runtime roles are denied that prefix.

coordinator/control-panel.env is the optional operator console's Docker env file
(exactly the CONTROL_PANEL_KEYS below, loopback API origin, no other settings). The
coordinator download installs it root:root 0600 only when --control-panel-env is
given. A missing object means "panel not configured": nothing is installed and an
existing local copy is removed. The coordinator role has no s3:ListBucket, so S3
reports a missing key as AccessDenied; both NoSuchKey and AccessDenied are treated
as absence, while any other failure still fails the download.

coordinator/github-app.json is a separate optional appId/privateKey bundle, published
with publish-github-app directly from a private PEM source. --github-app-file installs
it for the panel only (runtime UID/GID, mode 0400); never merge it into an env file.
It follows the same optional-object absence policy as the control panel. All objects
are validated before replacement. GitHub, not this tool, establishes app authorization.

Every downloaded payload is validated before local replacement. Replacement is
atomic per file, NOT across a set: stop runtimes before changing credentials/TLS.
No secret payload, subprocess stderr, provider response or source path is logged.
"""

import argparse
import base64
import binascii
import contextlib
import json
import math
import os
import platform
import pwd
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

LIMIT = 128 * 1024
QA_REPOSITORIES = ("client", "server", "parser", "social-data-package")
DEPLOYMENT_REPOSITORIES = (*QA_REPOSITORIES, "signaling")
QA_ENV_OBJECTS = tuple("qa-env/" + repository + ".env" for repository in QA_REPOSITORIES)
OBJECTS = (
    "codex/auth.json", "github/token", "coordinator/runtime.env",
    "worker/codex-config.toml", "worker/playwright-secrets.env", "worker/deployments.json",
    "worker/runtime.env", "tls/coordinator.crt", "tls/coordinator.key", "tls/ca.crt",
    "operator-env/factory.env", "coordinator/control-panel.env", "coordinator/github-app.json",
) + QA_ENV_OBJECTS
CONTROL_PANEL_OBJECT = "coordinator/control-panel.env"
GITHUB_APP_OBJECT = "coordinator/github-app.json"
CONTROL_PANEL_KEYS = frozenset({
    "FACTORY_UI_URL", "FACTORY_UI_GOOGLE_CLIENT_ID", "FACTORY_UI_GOOGLE_CLIENT_SECRET",
    "FACTORY_UI_SESSION_SECRET", "FACTORY_API_ORIGIN", "FACTORY_CONTROL_PLANE_TOKEN",
})
# Optional: the organization settings in docs/configuration.md.
CONTROL_PANEL_OPTIONAL_KEYS = frozenset({
    "FACTORY_UI_DEMO", "FACTORY_GITHUB_ORGANIZATION", "FACTORY_OPERATOR_EMAIL_DOMAIN",
})
# The panel runs on the coordinator host and reaches the control plane over loopback.
CONTROL_PANEL_API_ORIGIN = "http://127.0.0.1:3213"
# deploy-host.sh re-validates with the same value alphabet before starting the panel.
CONTROL_PANEL_VALUE = r"[A-Za-z0-9_.:/+=~-]+"
CONTROL_PANEL_SECRET = r"[A-Za-z0-9_.~+/=-]{32,512}"
ABSENT_OBJECT = re.compile(rb"An error occurred \((?:NoSuchKey|AccessDenied|404|403)\)")
QA_ENV_DIRECTORY = Path("/etc/factory-private/qa-env")
QA_PACKAGES_TOKEN = "github-packages.token"
QA_DEPLOYMENT_FILE = Path("/etc/factory-private/deployment-metadata/deployments.json")
TLS_NAMES = {
    "tls/coordinator.crt": "server.cert.pem",
    "tls/coordinator.key": "server.key.pem",
    "tls/ca.crt": "ca.cert.pem",
}
FORBIDDEN = {
    ".git", ".delta", "src", "source", "sources", "workspace", "workspaces",
    "worktree", "worktrees", "evidence", "qa-evidence", "artifacts", "projects",
    "repos", "repositories", "checkout", "checkouts",
}


class CredentialError(Exception):
    """Only fixed, payload-independent messages are safe to display."""


def require(condition, message):
    if not condition:
        raise CredentialError(message)


def run(command, *, limit=LIMIT, allowed_returncodes=(0,), absent=False):
    """Keep all child output private; bound time and the output we read.

    With absent=True a provider "missing/denied object" error returns None. Only the
    fixed AWS error code is matched; the error text is never displayed or stored.
    """
    root = temporary_root()
    with tempfile.TemporaryFile(dir=root) as output, tempfile.TemporaryFile(dir=root) as errors:
        try:
            result = subprocess.run(
                command, stdin=subprocess.DEVNULL, stdout=output,
                stderr=errors if absent else subprocess.DEVNULL, timeout=60, check=False,
                env={**os.environ, "AWS_PAGER": "", "AWS_CLI_AUTO_PROMPT": "off"},
            )
        except (OSError, subprocess.TimeoutExpired):
            raise CredentialError("Required host tool failed or timed out.") from None
        if absent and result.returncode not in allowed_returncodes:
            errors.seek(0)
            if ABSENT_OBJECT.search(errors.read(4096)):
                return None
        require(result.returncode in allowed_returncodes, "Provider/tool operation failed; check access and renew credentials if expired.")
        require(output.tell() <= limit, "Provider/tool output exceeded the size limit.")
        output.seek(0)
        return output.read()


def github_token():
    # gh's token stays in memory until the validated private upload body is
    # staged. Never put it in argv, environment, tool output or shell substitution.
    try:
        result = subprocess.run(
            ["gh", "auth", "token", "--hostname", "github.com"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=60, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise CredentialError("GitHub CLI failed or timed out; authenticate on the Mac.") from None
    require(result.returncode == 0, "GitHub CLI token capture failed; authenticate on the Mac.")
    require(len(result.stdout) <= LIMIT, "GitHub CLI output exceeded the size limit.")
    return result.stdout


def private_path(value):
    path = Path(value)
    require(path.is_absolute() and ".." not in path.parts, "Credential paths must be absolute without parent traversal.")
    require(not any(part.lower() in FORBIDDEN for part in path.parts), "Credentials cannot be placed in source, workspace or evidence paths.")
    for ancestor in (path, *path.parents):
        require(not os.path.lexists(ancestor / ".git"), "Credentials cannot be placed under a Git checkout.")
    return path


def temporary_root():
    # Canonical system-temp root avoids macOS /var -> /private/var aliases.
    # An operator TMPDIR under a worktree must fail before any payload is written.
    path = private_path(str(Path(tempfile.gettempdir()).resolve()))
    with directory(path):
        pass
    return str(path)


@contextlib.contextmanager
def directory(path, *, create=False):
    """Walk with no-follow descriptors; never resolve a symlink for a secret."""
    path = private_path(str(path))
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for index, part in enumerate(path.parts[1:]):
            created = False
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    created = True
                except FileExistsError:
                    pass
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
            if created and index < len(path.parts) - 2:
                os.fchmod(fd, 0o755)
            info = os.fstat(fd)
            require(
                not info.st_mode & 0o022 or
                (info.st_uid == 0 and info.st_mode & stat.S_ISVTX),
                "Credential path has an unsafe writable ancestor.",
            )
        yield fd
    finally:
        os.close(fd)


def read_private(value):
    path = private_path(value)
    with directory(path.parent) as parent:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "Source must be a singly linked regular private file.")
            require(info.st_uid == os.geteuid() and not info.st_mode & 0o077, "Source must be owned by the publisher and private (mode 0600 or 0400).")
            require(0 < info.st_size <= LIMIT, "Source is empty or exceeds the size limit.")
            data = source.read(LIMIT + 1)
            require(0 < len(data) <= LIMIT, "Source is empty or exceeds the size limit.")
            return data


def validate_playwright_secrets(text):
    """Validate single-line dotenv data without evaluating or rewriting values."""
    require(all(ord(char) >= 32 or char in "\t\r\n" for char in text)
            and "\r" not in text.replace("\r\n", ""),
            "Playwright secrets contain unsupported control characters.")
    names = set()
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"(PRODUCT_STAGING_QA_EMAIL|PRODUCT_STAGING_QA_PASSWORD)\s*=\s*(.*)", line)
        require(match is not None, "Playwright secrets must contain only the two named staging QA assignments.")
        name, value = match.groups()
        require(name not in names, "Playwright secrets contain duplicate names.")
        # Literal dollar signs are valid passwords. Refuse expansion expressions,
        # not ordinary credential characters; this file is never a shell script.
        require("${" not in value and "$(" not in value, "Playwright secrets must not contain interpolation.")
        if value.startswith(("'", '"', "`")):
            quote = value[0]
            quoted = re.fullmatch(
                re.escape(quote) + r"((?:\\.|[^" + re.escape(quote) + r"\\])*)"
                + re.escape(quote) + r"\s*(?:#.*)?", value,
            )
            require(quoted is not None, "Playwright secrets must use single-line dotenv values.")
            value = quoted.group(1)
            # dotenv expands these only inside double quotes; resulting multiline
            # values are not allowed. Keep every other quote/space/escape intact.
            require(quote != '"' or ("\\n" not in value and "\\r" not in value),
                    "Playwright secrets must not expand to multiline values.")
        else:
            value = value.split("#", 1)[0].strip()
        require(bool(value), "Playwright secrets must have nonempty values.")
        names.add(name)
    require(names == {"PRODUCT_STAGING_QA_EMAIL", "PRODUCT_STAGING_QA_PASSWORD"},
            "Playwright secrets require both named staging QA values.")


def validate_control_panel(text):
    """Docker env-file data for the panel container only; never shell code."""
    require(all(ord(char) >= 32 or char == "\n" for char in text), "Control panel env contains unsupported control characters.")
    settings = {}
    for line in text.split("\n"):
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"([A-Z][A-Z0-9_]*)=(" + CONTROL_PANEL_VALUE + ")", line)
        require(match is not None, "Control panel env must use KEY=value lines without quotes, spaces or indentation.")
        name, value = match.groups()
        require(name in CONTROL_PANEL_KEYS or name in CONTROL_PANEL_OPTIONAL_KEYS, "Control panel env contains an unsupported setting.")
        require(name not in settings, "Control panel env contains duplicate keys.")
        settings[name] = value
    require(CONTROL_PANEL_KEYS <= set(settings), "Control panel env is missing required settings.")
    require(settings.get("FACTORY_UI_DEMO", "0") == "0", "Control panel preview sign-in must stay disabled.")
    require(settings["FACTORY_API_ORIGIN"] == CONTROL_PANEL_API_ORIGIN, "Control panel API origin must be " + CONTROL_PANEL_API_ORIGIN + ".")
    require(re.fullmatch(r"https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+", settings["FACTORY_UI_URL"]) is not None,
            "Control panel URL must be a bare https:// hostname origin.")
    require(re.fullmatch(r"[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com", settings["FACTORY_UI_GOOGLE_CLIENT_ID"]) is not None,
            "Control panel Google client ID format is invalid.")
    require(re.fullmatch(r"[A-Za-z0-9_-]{16,256}", settings["FACTORY_UI_GOOGLE_CLIENT_SECRET"]) is not None,
            "Control panel Google client secret format is invalid.")
    for name in ("FACTORY_UI_SESSION_SECRET", "FACTORY_CONTROL_PLANE_TOKEN"):
        require(re.fullmatch(CONTROL_PANEL_SECRET, settings[name]) is not None, "Control panel secrets need 32-512 URL/base64-safe characters.")
    require(settings["FACTORY_UI_SESSION_SECRET"] != settings["FACTORY_CONTROL_PLANE_TOKEN"], "Control panel session secret must differ from the management token.")
    return settings


def validate_deployments(text):
    value = json.loads(text)
    require(isinstance(value, dict) and set(value) <= {"vercelToken", "renderToken", "targets"}, "Invalid deployment configuration.")
    for name in ("vercelToken", "renderToken"):
        if name in value:
            require(isinstance(value[name], str) and 0 < len(value[name]) <= 4096 and re.fullmatch(r"[^\s]+", value[name]) is not None, "Invalid provider credential.")
    targets = value.get("targets")
    require(isinstance(targets, list) and len(targets) <= len(DEPLOYMENT_REPOSITORIES), "Invalid deployment targets.")
    seen = set()
    for target in targets:
        require(isinstance(target, dict), "Invalid deployment target.")
        repository = target.get("repository")
        provider = target.get("provider")
        require(repository in DEPLOYMENT_REPOSITORIES and repository not in seen and provider in ("vercel", "render"), "Invalid or duplicate deployment target.")
        seen.add(repository)
        fields = {"repository", "provider", "gitRepository", "hostname"}
        fields |= {"projectId", "teamId"} if provider == "vercel" else {"serviceId"}
        require(set(target) <= fields, "Unsupported deployment target field.")
        require(isinstance(target.get("gitRepository"), str) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", target["gitRepository"]) is not None, "Invalid source repository.")
        for key in ({"projectId"} if provider == "vercel" else {"serviceId"}):
            require(isinstance(target.get(key), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", target[key]) is not None, "Invalid deployment target ID.")
        if "teamId" in target:
            require(isinstance(target["teamId"], str) and re.fullmatch(r"[A-Za-z0-9_-]{1,160}", target["teamId"]) is not None, "Invalid deployment team.")
        if provider == "vercel" or "hostname" in target:
            require(isinstance(target.get("hostname"), str) and re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,252}", target["hostname"]) is not None, "Invalid deployment hostname.")
        require(bool(value.get(provider + "Token")), "Missing deployment provider credential.")


def validate_github_app(text):
    value = json.loads(text)
    require(isinstance(value, dict) and set(value) == {"appId", "privateKey"},
            "GitHub App bundle requires exactly appId and privateKey.")
    app_id, key = value["appId"], value["privateKey"]
    require(isinstance(app_id, str) and re.fullmatch(r"[1-9][0-9]{0,15}", app_id) is not None
            and int(app_id) <= 9007199254740991, "GitHub App ID must be a positive safe integer.")
    require(isinstance(key, str) and re.fullmatch(
        r"-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\n[A-Za-z0-9+/=\r\n]+-----END \1-----\n?",
        key) is not None, "GitHub App key must be an unencrypted RSA PEM.")
    with tempfile.TemporaryDirectory(prefix="factory-app-validation-", dir=temporary_root()) as temp:
        source = save_stage(Path(temp), "key.pem", key.encode())
        run(["openssl", "rsa", "-in", str(source), "-passin", "pass:", "-check", "-noout"])
        modulus = run(["openssl", "rsa", "-in", str(source), "-passin", "pass:", "-modulus", "-noout"])
        require(re.fullmatch(rb"Modulus=[A-Fa-f0-9]+\n?", modulus) is not None
                and int(modulus.split(b"=", 1)[1], 16).bit_length() >= 2048,
                "GitHub App RSA key must be at least 2048 bits.")


def validate(key, data, *, consumer=None):
    require(key in OBJECTS, "Unsupported credential object.")
    require(0 < len(data) <= LIMIT and b"\0" not in data, "Credential payload is empty, oversized or contains NUL.")
    try:
        text = data.decode("utf-8")
        if key == "codex/auth.json":
            auth = json.loads(text)
            require(isinstance(auth, dict) and auth.get("auth_mode") == "chatgpt", "Codex source must be a real ChatGPT file-cache login.")
            require(not auth.get("OPENAI_API_KEY"), "API keys are not accepted as Codex login credentials.")
            tokens = auth.get("tokens")
            require(isinstance(tokens, dict) and all(
                isinstance(tokens.get(name), str) and tokens[name]
                for name in ("access_token", "account_id")
            ), "Codex login cache is incomplete; run codex login on the Mac.")
            for name in ("refresh_token", "id_token"):
                require(name not in tokens or (isinstance(tokens[name], str) and tokens[name]), "Optional Codex token fields must be nonempty strings.")
            parts = tokens["access_token"].split(".")
            require(len(parts) == 3, "Codex token format is invalid; log in again on the Mac.")
            claims = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
            expiry = claims.get("exp") if isinstance(claims, dict) else None
            require(isinstance(expiry, (int, float)) and not isinstance(expiry, bool) and math.isfinite(expiry), "Codex token format is invalid; log in again on the Mac.")
            # The worker's first Codex call renews an expired access token in
            # place and the supervisor writes it back; that needs a refresh token.
            # Publication and the coordinator (which never runs this renewal at
            # boot) still require a currently valid access token.
            require(expiry > time.time() + 60 or (consumer == "worker" and bool(tokens.get("refresh_token"))),
                    "Codex auth expired or near expiry; log in again on the Mac and republish.")
            # Same account/user identity rule as the factory native bridge.
            identity = claims.get("https://api.openai.com/auth")
            require(isinstance(identity, dict), "Codex token identity is missing.")
            require(all(name not in identity or (
                isinstance(identity[name], str) and identity[name]
            ) for name in ("user_id", "chatgpt_user_id")), "Codex user identity format is invalid.")
            account = identity.get("chatgpt_account_id")
            user = identity.get("user_id") or identity.get("chatgpt_user_id")
            require(isinstance(account, str) and account and account == tokens["account_id"]
                    and isinstance(user, str) and user, "Codex cached account and token identity do not match.")
        elif key == "github/token":
            require(re.fullmatch(r"(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,1024}\n?", text) is not None, "GitHub token format is invalid.")
        elif key == "worker/deployments.json":
            validate_deployments(text)
        elif key == "worker/codex-config.toml":
            # Codex, not a partial TOML parser, validates its curated MCP profile.
            pass
        elif key == "worker/playwright-secrets.env":
            validate_playwright_secrets(text)
        elif key == CONTROL_PANEL_OBJECT:
            validate_control_panel(text)
        elif key == GITHUB_APP_OBJECT:
            validate_github_app(text)
        elif key.endswith("/runtime.env"):
            require(all(ord(char) >= 32 or char in "\r\n" for char in text)
                    and "\r" not in text.replace("\r\n", ""), "Runtime env contains unsupported control characters.")
            names = set()
            for line in text.splitlines():
                if not line or line.startswith("#"):
                    continue
                require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=[^\r\n]*", line) is not None, "Runtime payload must use KEY=value Docker env-file syntax.")
                name = line.split("=", 1)[0]
                require(name not in names, "Runtime env contains duplicate keys.")
                require(not name.startswith("AWS_"), "Runtime env must not contain AWS credentials or AWS configuration.")
                names.add(name)
            require(bool(names), "Runtime env must contain at least one setting.")
        elif key.endswith(".crt"):
            require(text.startswith("-----BEGIN CERTIFICATE-----\n") and text.strip().endswith("-----END CERTIFICATE-----"), "TLS certificate payload must contain only a PEM certificate.")
            require(text.count("-----BEGIN CERTIFICATE-----") == 1, "TLS payload must contain a single certificate.")
        elif key == "tls/coordinator.key":
            require(re.fullmatch(
                r"-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----\n[A-Za-z0-9+/=\r\n]+-----END \1-----\s*", text
            ) is not None, "TLS key must be an unencrypted PEM leaf private key, never a CA signing key.")
    except (ValueError, TypeError, KeyError, UnicodeError, binascii.Error, OverflowError, RecursionError):
        raise CredentialError("Credential payload format is invalid.") from None
    return data


def aws(args, *command, allowed_returncodes=(0,), absent=False):
    options = ["aws", "--region", args.region, "--no-cli-pager", "--output", "json"]
    if args.profile:
        options += ["--profile", args.profile]
    return run([*options, *command], allowed_returncodes=allowed_returncodes, absent=absent)


def check_target(args):
    require(re.fullmatch(r"[0-9]{12}", args.account_id) is not None, "Target account must contain 12 digits.")
    require(re.fullmatch(r"[a-z]{2}(?:-[a-z]+)+-[1-9][0-9]*", args.region) is not None and not args.region.startswith("cn-"), "Provide an AWS commercial-region name.")
    require(not any(os.environ.get(key) for key in (
        "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "AWS_ENDPOINT_URL_STS",
    )), "Custom AWS endpoints are not accepted.")
    os.environ["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] = "true"
    # CLI history can retain request/response payloads, independently of stdout.
    # Missing setting (exit 1, empty stdout) means disabled by CLI default.
    history = aws(args, "configure", "get", "cli_history", allowed_returncodes=(0, 1)).strip()
    require(history in (b"", b"disabled"), "Disable AWS CLI history before handling credentials.")
    identity = json.loads(aws(args, "sts", "get-caller-identity"))
    require(isinstance(identity, dict) and identity.get("Account") == args.account_id, "AWS identity does not match the pinned target account.")
    args.bucket = f"factory-credentials-{args.account_id}-{args.region}"
    location = json.loads(aws(args, "s3api", "get-bucket-location", "--bucket", args.bucket, "--expected-bucket-owner", args.account_id))
    require(isinstance(location, dict), "AWS returned an invalid bucket location response.")
    actual = location.get("LocationConstraint") or "us-east-1"
    require(actual == args.region, "Credential bucket does not match the pinned region.")


def save_stage(directory_path, name, data):
    path = directory_path / name
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as output:
        output.write(data)
    return path


def tls_tool(*arguments):
    tool = Path(__file__).resolve().with_name("private_tls.py")
    return json.loads(run([sys.executable, str(tool), *arguments]))


def stage_tls(stage, payloads):
    bundle = stage / ("leaf-" + secrets.token_hex(16))
    bundle.mkdir(mode=0o700)
    for key, name in TLS_NAMES.items():
        if key in payloads:
            save_stage(bundle, name, payloads[key])
    return bundle


def publish(args):
    require(platform.system() == "Darwin", "Credential publication is restricted to the designated Mac.")
    require(bool(args.profile), "Publication requires an explicit operator AWS profile.")
    with tempfile.TemporaryDirectory(prefix="factory-credentials-", dir=temporary_root()) as temp:
        stage = Path(temp)
        if args.object in TLS_NAMES:
            require(bool(args.tls_bundle) and bool(args.tls_hostname) and not args.source and not args.github_auth_token, "TLS publication requires --tls-bundle and --tls-hostname, not --source.")
            bundle_source = private_path(args.tls_bundle)
            with directory(bundle_source) as source_fd:
                require(set(os.listdir(source_fd)) == set(TLS_NAMES.values()), "TLS bundle must contain only the three leaf/CA files; no CA signing key.")
            payloads = {key: validate(key, read_private(str(bundle_source / name))) for key, name in TLS_NAMES.items()}
            bundle = stage_tls(stage, payloads)
            tls_tool("inspect", "--bundle", str(bundle), "--hostname", args.tls_hostname)
            data = payloads[args.object]
        else:
            require(not args.tls_bundle and not args.tls_hostname, "TLS options are only valid for TLS objects.")
            require(bool(args.source) != bool(args.github_auth_token), "Choose one private source file or gh auth token capture.")
            require(not args.github_auth_token or args.object == "github/token", "gh token capture is only valid for github/token.")
            data = github_token() if args.github_auth_token else read_private(args.source)
            validate(args.object, data)
        payload = save_stage(stage, "payload", data)
        check_target(args)
        aws(args, "s3api", "put-object", "--bucket", args.bucket, "--key", args.object,
            "--body", str(payload), "--server-side-encryption", "AES256",
            "--expected-bucket-owner", args.account_id)
    print("Credential object published. Restart stopped consumers after downloading; shared Codex refresh tokens are not immutable.")


def runtime_identity(value):
    if value.isdigit():
        uid = int(value)
        try:
            entry = pwd.getpwuid(uid)
            gid = entry.pw_gid
        except KeyError:
            gid = uid
    else:
        entry = pwd.getpwnam(value)
        uid, gid = entry.pw_uid, entry.pw_gid
    require(0 < uid < 2**31 and 0 < gid < 2**31, "Runtime user must be a nonroot UID/GID.")
    return uid, gid


def publish_github_app(args):
    require(platform.system() == "Darwin", "Credential publication is restricted to the designated Mac.")
    require(bool(args.profile), "Publication requires an explicit operator AWS profile.")
    key = read_private(args.private_key_source).decode("utf-8")
    data = json.dumps({"appId": args.app_id, "privateKey": key}).encode()
    validate(GITHUB_APP_OBJECT, data)
    check_target(args)
    with tempfile.TemporaryDirectory(prefix="factory-app-publish-", dir=temporary_root()) as temp:
        payload = save_stage(Path(temp), "payload", data)
        aws(args, "s3api", "put-object", "--bucket", args.bucket, "--key", GITHUB_APP_OBJECT,
            "--body", str(payload), "--server-side-encryption", "AES256",
            "--expected-bucket-owner", args.account_id)
    print("GitHub App credential published privately. Prepare and deploy the panel before connecting.")


def install(path, data, uid, gid, mode, *, dir_uid, dir_gid, dir_mode, preserve_parent=False):
    path = private_path(str(path))
    with directory(path.parent, create=True) as parent:
        info = os.fstat(parent)
        # Newly created directories are root-owned 0700. Only narrow/assign the
        # explicit leaf credential directory; never chmod existing ancestors.
        if not preserve_parent and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (0, 0, 0o700):
            os.fchown(parent, dir_uid, dir_gid)
            os.fchmod(parent, dir_mode)
        info = os.fstat(parent)
        if preserve_parent:
            require(info.st_uid == 0 and not info.st_mode & 0o022, "Runtime env parent must be root-owned and not group/world-writable.")
        else:
            require((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) == (dir_uid, dir_gid, dir_mode), "Destination directory ownership/mode differs from the required private layout.")
        try:
            current = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
            require(stat.S_ISREG(current.st_mode) and current.st_nlink == 1, "Destination must be a nonsymlink regular file.")
            require((current.st_uid, current.st_gid, stat.S_IMODE(current.st_mode)) == (uid, gid, mode), "Existing credential ownership/mode is unsafe; refusing replacement.")
        except FileNotFoundError:
            pass
        name = ".credential-" + secrets.token_hex(16)
        try:
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
            with os.fdopen(fd, "wb") as output:
                os.fchown(output.fileno(), uid, gid)
                os.fchmod(output.fileno(), mode)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(name, path.name, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
        finally:
            try:
                os.unlink(name, dir_fd=parent)
            except FileNotFoundError:
                pass


def remove_private(path):
    """Unconfigure an optional file: unlink a regular file or stray symlink, never follow it."""
    with directory(path.parent) as parent:
        try:
            current = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            return
        require(stat.S_ISREG(current.st_mode) or stat.S_ISLNK(current.st_mode), "Optional credential destination must be a file.")
        os.unlink(path.name, dir_fd=parent)
        os.fsync(parent)


def download(args):
    require(os.geteuid() == 0, "Credential downloads require root for private runtime-user installation.")
    uid, gid = runtime_identity(args.runtime_user)
    qa_env = getattr(args, "qa_envs", False)
    qa_deployments = getattr(args, "qa_deployments", False)
    require(not qa_deployments or args.consumer == "worker", "Deployment credentials are worker-only downloads.")
    require(not qa_env or args.consumer == "worker", "QA envs are worker-only downloads.")
    control_panel = getattr(args, "control_panel_env", None)
    require(not control_panel or args.consumer == "coordinator", "The control panel env is a coordinator-only download.")
    github_app = getattr(args, "github_app_file", None)
    require(not github_app or (args.consumer == "coordinator" and control_panel),
            "GitHub App credentials require a coordinator control panel download.")
    paths = [private_path(value) for value in (args.runtime_env, args.codex_dir, args.github_dir, args.tls_dir)]
    if args.consumer == "worker":
        paths.append(paths[0].parent / "playwright-secrets.env")
    if qa_env:
        paths.extend(QA_ENV_DIRECTORY / (repository + ".env") for repository in QA_REPOSITORIES)
        paths.append(QA_ENV_DIRECTORY / QA_PACKAGES_TOKEN)
    if qa_deployments:
        paths.append(QA_DEPLOYMENT_FILE)
    if control_panel:
        control_panel = private_path(control_panel)
        paths.append(control_panel)
    if github_app:
        github_app = private_path(github_app)
        paths.append(github_app)
    require(all(a != b and a not in b.parents and b not in a.parents
                for i, a in enumerate(paths) for b in paths[i + 1:]), "Credential destination paths must be separate, nonoverlapping locations.")
    require(args.tls_dir == "/etc/factory/tls", "TLS installation is pinned to /etc/factory/tls.")
    if args.consumer == "coordinator":
        require(not args.tls_ca_sha256, "Worker CA pin is not a coordinator option.")
        require(bool(args.tls_hostname) and re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,252}", args.tls_hostname) is not None, "Coordinator download requires --tls-hostname matching its private DNS certificate.")
        require(uid == 1000 and gid == 1000, "Coordinator TLS installation requires runtime UID/GID 1000.")
    else:
        require(not args.tls_hostname, "Coordinator TLS hostname is not a worker option.")
        require(bool(args.tls_ca_sha256) and re.fullmatch(r"[a-f0-9]{64}", args.tls_ca_sha256) is not None, "Worker download requires an out-of-band trusted --tls-ca-sha256 PEM pin.")
    keys = ["codex/auth.json", "github/token", f"{args.consumer}/runtime.env", "tls/ca.crt"]
    if args.consumer == "coordinator":
        keys += ["tls/coordinator.crt", "tls/coordinator.key"]
    else:
        keys += ["worker/codex-config.toml", "worker/playwright-secrets.env"]
    if qa_env:
        keys.extend(QA_ENV_OBJECTS)
    if qa_deployments:
        keys.append("worker/deployments.json")
    check_target(args)
    with tempfile.TemporaryDirectory(prefix="factory-credentials-", dir=temporary_root()) as temp:
        payloads = {}
        for index, key in enumerate(keys):
            target = Path(temp) / str(index)
            aws(args, "s3api", "get-object", "--bucket", args.bucket, "--key", key,
                "--expected-bucket-owner", args.account_id, "--range", f"bytes=0-{LIMIT}", str(target))
            payloads[key] = validate(key, read_private(str(target)), consumer=args.consumer)
        panel_payload = None
        app_payload = None
        if control_panel:
            target = Path(temp) / "control-panel"
            fetched = aws(args, "s3api", "get-object", "--bucket", args.bucket, "--key", CONTROL_PANEL_OBJECT,
                          "--expected-bucket-owner", args.account_id, "--range", f"bytes=0-{LIMIT}", str(target),
                          absent=True)
            if fetched is not None:
                panel_payload = validate(CONTROL_PANEL_OBJECT, read_private(str(target)))
        if github_app and panel_payload is not None:
            target = Path(temp) / "github-app"
            fetched = aws(args, "s3api", "get-object", "--bucket", args.bucket, "--key", GITHUB_APP_OBJECT,
                          "--expected-bucket-owner", args.account_id, "--range", f"bytes=0-{LIMIT}", str(target),
                          absent=True)
            if fetched is not None:
                app_payload = validate(GITHUB_APP_OBJECT, read_private(str(target)))
        bundle = stage_tls(Path(temp), payloads)
        if args.consumer == "coordinator":
            tls_receipt = tls_tool("install-coordinator", "--bundle", str(bundle), "--hostname", args.tls_hostname)
        else:
            tls_receipt = tls_tool(
                "install-worker", "--ca-cert", str(bundle / "ca.cert.pem"),
                "--sha256", args.tls_ca_sha256, "--runtime-user", args.runtime_user,
            )
        tls_directory = tls_receipt["installed_directory"]
        require(isinstance(tls_directory, str) and (
            re.fullmatch(r"/etc/factory/tls/leaf-[a-f0-9]{32}", tls_directory) is not None
            if args.consumer == "coordinator" else tls_directory == "/etc/factory/tls"
        ), "TLS installer returned an invalid receipt.")
        token = payloads["github/token"].decode().strip()
        if qa_env:
            for repository, key in zip(QA_REPOSITORIES, QA_ENV_OBJECTS):
                install(QA_ENV_DIRECTORY / (repository + ".env"), payloads[key], 0, 0, 0o600,
                        dir_uid=0, dir_gid=0, dir_mode=0o700)
            # Root app helper only: npm auth for the organization's private packages in app containers.
            install(QA_ENV_DIRECTORY / QA_PACKAGES_TOKEN, token.encode(), 0, 0, 0o600,
                    dir_uid=0, dir_gid=0, dir_mode=0o700)
        if qa_deployments:
            install(QA_DEPLOYMENT_FILE, payloads["worker/deployments.json"], 0, 0, 0o600,
                    dir_uid=0, dir_gid=0, dir_mode=0o700)
        env, codex, github, _tls = paths[:4]
        install(env, payloads[f"{args.consumer}/runtime.env"], 0, 0, 0o600, dir_uid=0, dir_gid=0, dir_mode=0o700, preserve_parent=True)
        install(codex / "auth.json", payloads["codex/auth.json"], uid, gid, 0o600, dir_uid=uid, dir_gid=gid, dir_mode=0o700)
        if args.consumer == "worker":
            install(codex / "config.toml", payloads["worker/codex-config.toml"], uid, gid, 0o600, dir_uid=uid, dir_gid=gid, dir_mode=0o700)
            install(paths[4], payloads["worker/playwright-secrets.env"], uid, gid, 0o600, dir_uid=0, dir_gid=0, dir_mode=0o700, preserve_parent=True)
        hosts = ("github.com:\n    oauth_token: " + json.dumps(token) + "\n    git_protocol: https\n").encode()
        install(github / "hosts.yml", hosts, uid, gid, 0o600, dir_uid=uid, dir_gid=gid, dir_mode=0o700)
        if panel_payload is not None:
            # Root-only: deploy-host.sh hands it to the panel container as --env-file.
            install(control_panel, panel_payload, 0, 0, 0o600, dir_uid=0, dir_gid=0, dir_mode=0o700, preserve_parent=True)
        elif control_panel:
            remove_private(control_panel)
        if app_payload is not None:
            install(github_app, app_payload, uid, gid, 0o400,
                    dir_uid=0, dir_gid=0, dir_mode=0o700, preserve_parent=True)
        elif github_app:
            remove_private(github_app)
    print(json.dumps({
        "consumer": args.consumer, "runtime_env": str(env), "codex_dir": str(codex),
        "github_dir": str(github), "tls_directory": tls_directory,
        **({"control_panel_env": str(control_panel) if panel_payload is not None else None} if control_panel else {}),
        **({"github_app_file": str(github_app) if app_payload is not None else None} if github_app else {}),
    }))


def download_qa_env(args):
    """Explicit root-only single-object sync, independent of login/TLS refreshes."""
    require(os.geteuid() == 0, "QA env downloads require root.")
    require(args.repository in QA_REPOSITORIES, "Unsupported QA repository.")
    key = "qa-env/" + args.repository + ".env"
    check_target(args)
    with tempfile.TemporaryDirectory(prefix="factory-qa-env-", dir=temporary_root()) as temp:
        target = Path(temp) / "payload"
        aws(args, "s3api", "get-object", "--bucket", args.bucket,
            "--key", key, "--expected-bucket-owner", args.account_id,
            "--range", f"bytes=0-{LIMIT}", str(target))
        payload = validate(key, read_private(str(target)))
        install(QA_ENV_DIRECTORY / (args.repository + ".env"), payload, 0, 0, 0o600,
                dir_uid=0, dir_gid=0, dir_mode=0o700)
    print("QA env installed privately; no agent environment settings changed.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    handlers = {"publish": publish, "publish-github-app": publish_github_app,
                "download": download, "download-qa-env": download_qa_env}
    for command in handlers:
        child = sub.add_parser(command)
        child.add_argument("--account-id", required=True)
        child.add_argument("--region", required=True)
        child.add_argument("--profile")
        if command == "publish":
            child.add_argument("--object", choices=OBJECTS, required=True)
            child.add_argument("--source", help="Explicit private source file outside source/workspace/evidence/Git; required for worker profiles and named secrets. Curated Codex profile must define agentmail; structured QA owns playwright overrides; Codex CLI validates TOML/MCP.")
            child.add_argument("--github-auth-token", action="store_true")
            child.add_argument("--tls-bundle", help="Private three-file leaf bundle required for every TLS object")
            child.add_argument("--tls-hostname")
        elif command == "publish-github-app":
            child.add_argument("--app-id", required=True)
            child.add_argument("--private-key-source", required=True,
                               help="Absolute private PEM path outside Git/workspace/evidence; contents never enter argv or an env file.")
        elif command == "download":
            child.add_argument("--consumer", choices=("coordinator", "worker"), required=True)
            child.add_argument("--runtime-env", required=True)
            child.add_argument("--codex-dir", required=True)
            child.add_argument("--github-dir", required=True)
            child.add_argument("--tls-dir", required=True)
            child.add_argument("--tls-hostname")
            child.add_argument("--tls-ca-sha256", help="Worker trust pin, delivered out-of-band; never derive it from the download")
            child.add_argument("--runtime-user", required=True)
            child.add_argument("--qa-deployments", action="store_true", help="Install worker/deployments.json root-only for the deployment metadata helper; worker consumer only.")
            child.add_argument("--control-panel-env", help="Coordinator only: install optional coordinator/control-panel.env here root-only 0600; an absent object removes this file and leaves the panel unconfigured.")
            child.add_argument("--github-app-file", help="Coordinator panel only: install optional coordinator/github-app.json here for runtime UID/GID, mode 0400. Requires --control-panel-env; absent/denied object removes the local copy.")
            child.add_argument("--qa-envs", action="store_true", help="Also install the four product QA envs and the QA app GitHub Packages token (from github/token) root-only; worker consumer only. Missing/invalid objects fail startup.")
        else:
            child.add_argument("--repository", choices=QA_REPOSITORIES, default="server")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        handlers[args.command](args)
    except CredentialError as error:
        print(f"factory credentials: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError, subprocess.SubprocessError):
        print("factory credentials: operation failed; inspect private configuration and host tool availability.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
