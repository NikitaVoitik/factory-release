#!/usr/bin/env bash
set -euo pipefail
umask 022

usage() {
  cat <<'HELP'
Usage: sudo bash tools/prepare-qa-worker.sh --user USER --factory-root PATH --workspace-root PATH

Prepare an AL2023 x86-64 host with no running worker jobs. USER must already
exist and be nonroot; PATHs must be absolute. The factory checkout must already
be supplied by the operator, writable by USER, and include Dockerfile, agents,
src, tools and the frozen pnpm lockfile. Existing workspace contents are retained.
Run again to repair prerequisites; dependency installation may replace
node_modules. Installs OS packages and pinned tools under /opt/product-factory-qa.
Does not provision credentials or start a job/service.

For a code-only release, add --code-only-from PREPARED_ROOT. The new checkout
must be a distinct sibling of the currently installed release. This mode
refuses changed dependency/tool contracts or an active host; it performs no
downloads, installs, native rebuilds or service changes. Keep the original
dependency-owning release: the new checkout links its prepared node_modules.
Use root-managed copies of these tools when invoking them as root.

For explicit service installation after preparation, use
  python3 tools/install-qa-worker-service.py --help
That separate opt-in command installs the native one-attempt service; --enable
enables future coordinator-controlled power-on, never starts a job. Preparation
alone does not install, enable or start it. Do not prepare/repair with active jobs.

Later job invocation must use:
  PATH=/opt/product-factory-qa/bin:/usr/bin:/bin
  HOME=<USER's home>
  FACTORY_QA_WORKSPACE_ROOT=<workspace-root>
and run from the supplied factory checkout as USER. Source the generated
/opt/product-factory-qa/qa-browser.env in the job's shell to export worker-only
MCP Chromium/headless/sandbox settings. This file contains no credentials.

Operator-managed runtime inputs still required:
  FACTORY_REUSABLE_WORKER_ID (slot-1), FACTORY_WORKER_HTTPS_ORIGIN
  AWS_REGION and the existing EC2 instance profile for SSM/KMS/evidence access
  NODE_EXTRA_CA_CERTS=<trusted PEM CA path>, if private TLS needs it
  Codex authentication/configuration in USER's home (or CODEX_HOME)
  Codex MCP configuration: playwright must use the installed @playwright/mcp
    CLI from this checkout; agentmail auth as required. Structured QA already
    selects that CLI and forwards the browser settings from qa-browser.env,
    retaining its existing evidence configuration. The later job must load it.
  GitHub repository read authentication via USER's Git credential helper
    (never a credential-bearing remote URL); configure gh separately if needed
  Authorized staging URLs and PLAYWRIGHT_MCP_SECRETS_FILE when QA needs login
  Writable private artifact root and any product-specific runtime credentials

No secret is accepted on this command line, copied, logged or written to a
generated file. No S3 credential sync, ECR pull, IAM change, SSM managed-node enrollment,
Docker networking, IMDS change, reboot hook, mailbox read or EC2 lifecycle action
is performed. Reboot/job lifecycle is the separate opt-in service installation.
HELP
}

die() { printf '%s\n' "$1" >&2; exit 1; }
worker_user=
factory_root=
workspace_root=
code_only_from=
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --user|--factory-root|--workspace-root|--code-only-from)
      (($# >= 2)) || die "Missing option value."
      case "$1" in
        --user) worker_user=$2 ;;
        --factory-root) factory_root=$2 ;;
        --workspace-root) workspace_root=$2 ;;
        --code-only-from)
          [[ "$2" = /* ]] || die "Supply an absolute code-only baseline."
          code_only_from=$2 ;;
      esac
      shift 2 ;;
    *) die "Unknown option; use --help." ;;
  esac
done
[[ -n "$worker_user" && "$factory_root" = /* && "$workspace_root" = /* ]] ||
  die "Supply --user and absolute --factory-root/--workspace-root paths."
if [[ -z "$code_only_from" && -L "$factory_root/node_modules" ]]; then
  die "Full preparation refuses shared node_modules; supply a fresh release."
fi
[[ "$EUID" -eq 0 ]] || die "Preparation requires root; no changes made."
[[ "$(uname -m)" = x86_64 ]] || die "Only x86-64 is supported."
# shellcheck source=/dev/null
source /etc/os-release
[[ "$ID" = amzn && "$VERSION_ID" = 2023 ]] || die "Only Amazon Linux 2023 is supported."
if [[ -n "$code_only_from" ]]; then
  # Branch before full preparation resolves paths or changes any prerequisites.
  exec /usr/bin/python3 -I "$(dirname "$0")/prepare-qa-worker-code.py" \
    --user "$worker_user" --factory-root "$factory_root" \
    --workspace-root "$workspace_root" --from "$code_only_from"
fi
worker_uid=$(id -u -- "$worker_user") || die "Worker user does not exist."
[[ "$worker_uid" -ne 0 ]] || die "Worker must not run as root."
worker_home=$(getent passwd "$worker_user" | cut -d: -f6)
[[ "$worker_home" = /* && -d "$worker_home" ]] || die "Worker needs an existing home directory."
factory_root=$(realpath -e "$factory_root")
[[ ! -L "$factory_root/node_modules" ]] ||
  die "Full preparation refuses shared node_modules; supply a fresh release."
for file in Dockerfile package.json pnpm-lock.yaml pnpm-workspace.yaml src/worker/reusable-worker-main.ts tools/playwright-mcp.json agents/qa/config.json; do
  [[ -f "$factory_root/$file" ]] || die "Factory checkout is incomplete."
done

prefix=/opt/product-factory-qa
# Never repair an untrusted installation by recursively changing ownership.
# Refuse symlinked destinations or a prefix writable by the runtime identity.
[[ ! -L /opt && "$(stat -c %u /opt)" = 0 ]] || die "/opt must be root-managed."
[[ -z "$(find /opt -maxdepth 0 -perm /022 -print)" ]] ||
  die "/opt must not be group/world-writable."
for destination in "$prefix" "$prefix/bin" "$prefix/pnpm" \
  "$prefix/node-v22.21.1-linux-x64" "$prefix/bin/codex" "$prefix/bin/codex-code-mode-host" \
  "$prefix/codex-package.json" "$prefix/codex-resources" "$prefix/codex-path" "$prefix/bin/gh" "$prefix/qa-browser.env"; do
  [[ ! -L "$destination" ]] || die "Refusing a symlinked runtime destination."
done
if [[ -e "$prefix" ]]; then
  [[ -d "$prefix" ]] || die "Runtime prefix must be a directory."
  [[ -z "$(find "$prefix" -xdev ! -type l \( ! -user root -o -perm /022 \) -print -quit)" ]] ||
    die "Existing runtime prefix must be root-owned and not group/world-writable."
fi
as_worker() {
  /usr/sbin/runuser -u "$worker_user" -- env -i \
    HOME="$worker_home" USER="$worker_user" LOGNAME="$worker_user" \
    PLAYWRIGHT_BROWSERS_PATH="$worker_home/.cache/ms-playwright" \
    PATH="$prefix/bin:/usr/bin:/bin" LANG=C.UTF-8 CI=1 "$@"
}
as_worker test -w "$factory_root" || die "Worker cannot write the factory checkout."
as_worker test -w "$worker_home" || die "Worker cannot write its home."

# Keep release pins aligned with the existing image; refuse a drifted checkout.
node_version=22.21.1
node_sha=680d3f30b24a7ff24b98db5e96f294c0070f8f9078df658da1bce1b9c9873c88
codex_version=0.159.2
codex_sha=9e2d29a713b94478b240dec2f10e11324cd05fad76dc43e7c639bdf8a1337a6b
gh_version=2.91.0
gh_sha=304a0d2460f4a8847d2f192bad4e2a32cd9420d28716e7ae32198181b65b5f9c
grep -Fq "FROM node:$node_version-bookworm-slim" "$factory_root/Dockerfile" ||
  die "Node pin differs from Dockerfile; review preparation pins."
for pin in "rust-v$codex_version/" "$codex_sha" "/v$gh_version/" "$gh_sha"; do
  grep -Fq "$pin" "$factory_root/Dockerfile" ||
    die "Runtime tool pins differ from Dockerfile; review preparation pins."
done

# AL2023 is not a Playwright-supported distribution. Install its native library
# equivalents, then gate success on a real sandboxed Chromium launch below.
dnf install -y ca-certificates curl-minimal tar xz git python3 awscli-2 openssl make gcc-c++ \
  alsa-lib atk at-spi2-atk at-spi2-core cairo cups-libs dbus-libs expat \
  fontconfig freetype glib2 gtk3 libdrm libX11 libXcomposite libXdamage \
  libXcursor libXext libXfixes libXi libXrandr libXrender libXtst libxcb \
  libxkbcommon mesa-libgbm nspr nss pango liberation-sans-fonts
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
download() {
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
    --connect-timeout 20 --max-time 600 "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum --check --strict
}
download "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-x64.tar.xz" \
  "$tmp/node.tar.xz" "$node_sha"
download "https://github.com/openai/codex/releases/download/rust-v$codex_version/codex-package-x86_64-unknown-linux-musl.tar.gz" \
  "$tmp/codex.tar.gz" "$codex_sha"
download "https://github.com/cli/cli/releases/download/v$gh_version/gh_${gh_version}_linux_amd64.tar.gz" \
  "$tmp/gh.tar.gz" "$gh_sha"
tar --no-same-owner --no-same-permissions -xf "$tmp/node.tar.xz" -C "$tmp"
mkdir "$tmp/codex"
tar --no-same-owner --no-same-permissions -xzf "$tmp/codex.tar.gz" -C "$tmp/codex"
tar --no-same-owner --no-same-permissions -xzf "$tmp/gh.tar.gz" -C "$tmp"
install -d -m 755 "$prefix" "$prefix/bin"
cp -a "$tmp/node-v$node_version-linux-x64" "$prefix/"
for tool in node npm npx corepack; do
  ln -sfn "$prefix/node-v$node_version-linux-x64/bin/$tool" "$prefix/bin/$tool"
done
cp -a "$tmp/codex/." "$prefix/"
chmod 755 "$prefix/bin/codex" "$prefix/bin/codex-code-mode-host" \
  "$prefix/codex-resources/bwrap" "$prefix/codex-path/rg"
install -m 755 "$tmp/gh_${gh_version}_linux_amd64/bin/gh" "$prefix/bin/gh"
export PATH="$prefix/bin:/usr/bin:/bin"
node -e 'if (JSON.parse(require("fs").readFileSync(process.argv[1])).packageManager !== "pnpm@11.0.0") process.exit(1)' \
  "$factory_root/package.json" || die "pnpm pin changed; review preparation."
# Use an empty npm configuration/environment, not operator or root credentials.
touch "$tmp/user.npmrc" "$tmp/global.npmrc"
(
  cd "$tmp"
  env -i HOME="$tmp" PATH="$PATH" npm_config_userconfig="$tmp/user.npmrc" \
    npm_config_globalconfig="$tmp/global.npmrc" \
    npm install --prefix "$prefix/pnpm" --ignore-scripts --no-audit --no-fund pnpm@11.0.0
)
ln -sfn "$prefix/pnpm/node_modules/pnpm/bin/pnpm.mjs" "$prefix/bin/pnpm"
as_worker mkdir -p -m 700 "$workspace_root"
as_worker test -w "$workspace_root" || die "Worker cannot write workspace root."
# Exercise the real shell sandbox without authentication or a model turn.
# Executable presence alone does not prove the package can create its namespace.
as_worker bash -c '
  set -euo pipefail
  probe=$(mktemp -d "$1/.codex-sandbox-XXXXXX")
  trap '\''rm -rf -- "$probe"'\'' EXIT
  mkdir -m 700 "$probe/home" "$probe/workspace"
  printf "unchanged\n" > "$probe/outside"
  export HOME="$probe/home" CODEX_HOME="$probe/home"
  cd "$probe/workspace"
  codex --config '\''sandbox_mode="workspace-write"'\'' sandbox -- /bin/sh -c '\''
    set -eu
    printf "sandbox-ready\n" > journal
    if (printf "escaped\n" > "$1") 2>/dev/null; then exit 42; fi
  '\'' sh "$probe/outside"
  [[ "$(cat journal)" = sandbox-ready && "$(cat "$probe/outside")" = unchanged ]]
' bash "$workspace_root"
as_worker bash -c 'cd "$1" && pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild better-sqlite3 && node -e '\''require("better-sqlite3")(":memory:").close()'\''' \
  bash "$factory_root"
as_worker bash -c 'cd "$1" && node --input-type=module' bash "$factory_root" <<'JS'
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
const require = createRequire(`${process.cwd()}/package.json`);
// MCP and the E2E runner use different lockfile-pinned Playwright versions.
// Install and validate both rather than incorrectly preparing only E2E's browser.
for (const owner of ["@playwright/mcp", "@playwright/test"]) {
  const fromOwner = createRequire(require.resolve(owner));
  if (owner === "@playwright/mcp" &&
      fromOwner("playwright/package.json").version !== "1.64.0-alpha-1789764292000") {
    throw new Error("MCP Playwright pin changed; review worker browser environment contract");
  }
  const playwright = fromOwner("playwright");
  const install = spawnSync(process.execPath, [
    join(dirname(fromOwner.resolve("playwright/package.json")), "cli.js"), "install", "chromium",
  ], { stdio: "inherit" });
  if (install.status !== 0) throw new Error("Pinned Chromium installation failed");
  const videoDirectory = await mkdtemp("/tmp/fa-browser-");
  let browser;
  try {
    browser = await playwright.chromium.launch({
      executablePath: playwright.chromium.executablePath(),
      headless: true,
      chromiumSandbox: true,
    });
    const page = await browser.newPage({ recordVideo: { dir: videoDirectory } });
    await page.setContent("<title>Factory QA readiness</title>");
    if (await page.title() !== "Factory QA readiness") throw new Error("Browser page failed");
    const videoPath = await page.video().path();
    await page.close();
    if ((await stat(videoPath)).size === 0) throw new Error("Browser video failed");
  } catch {
    throw new Error("Sandboxed Chromium/video cannot run on this AL2023 host; preparation incomplete");
  } finally {
    await browser?.close();
    await rm(videoDirectory, { recursive: true, force: true });
  }
}
JS
browser_executable=$(as_worker bash -c 'cd "$1" && node -e '\''const r = require("node:module").createRequire(require.resolve("@playwright/mcp")); process.stdout.write(r("playwright").chromium.executablePath())'\''' \
  bash "$factory_root")
# The pinned MCP merges --config, then environment, then explicit CLI options.
# Structured QA forwards these explicitly set variables to its MCP child.
# Keep Chromium and FFmpeg lookup independent of private per-session HOME.
# Once the job loads this file, these options retain its evidence configuration
# without changing local QA. Preparation does not modify the Codex profile.
{
  printf '%s\n' 'export PLAYWRIGHT_MCP_BROWSER=chromium' \
    'export PLAYWRIGHT_MCP_HEADLESS=true' 'export PLAYWRIGHT_MCP_SANDBOX=true'
  printf 'export PLAYWRIGHT_MCP_EXECUTABLE_PATH=%q\n' "$browser_executable"
  printf 'export PLAYWRIGHT_BROWSERS_PATH=%q\n' "$worker_home/.cache/ms-playwright"
} > "$tmp/qa-browser.env"
install -m 644 "$tmp/qa-browser.env" "$prefix/qa-browser.env"
as_worker codex --version
as_worker gh --version
as_worker pnpm --version
printf '%s\n' "QA prerequisites prepared. Authentication, TLS trust and reboot/job service are NOT provisioned; use tools/install-qa-worker-service.py --help for explicit service setup."
