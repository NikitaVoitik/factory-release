#!/usr/bin/env bash
set -euo pipefail
umask 022

usage() {
  cat <<'HELP'
Usage: sudo bash tools/prepare-qa-runner-host.sh --image-id sha256:HEX
         [--archive PATH --archive-sha256 HEX]

Prepare an idle AL2023 x86-64 QA host for container mode (docs/qa-runner-container.md).
The runner image is the coordinator image digest: it already contains Node, Codex,
gh, pnpm, the pinned MCP Chromium, the factory source and its dependencies. The
host keeps only what must run outside the runner:

  Docker (root-only socket), Python 3, AWS CLI and OpenSSL for root credential sync;
  /opt/product-factory-qa/host/bin/node and the app helper's pinned dotenv/valibot,
  copied from the verified image (no second set of version pins).

With --archive, verify its SHA256 (from the publication receipt) and load it.
Without it, the image must already be loaded. Either way the loaded image must
have exactly --image-id and be linux/amd64. Pass that ID to
install-qa-worker-service.py --runner-image, then run the installed runner's
`check` phase before enabling the service.

Refuses an active QA host. No credentials, IAM, ECR, service installation,
service start or EC2 lifecycle action. The native tools under
/opt/product-factory-qa (from prepare-qa-worker.sh) are left in place for rollback.
HELP
}

die() { printf '%s\n' "$1" >&2; exit 1; }
image_id=
archive=
archive_sha256=
while (($#)); do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --image-id|--archive|--archive-sha256)
      (($# >= 2)) || die "Missing option value."
      case "$1" in
        --image-id) image_id=$2 ;;
        --archive) archive=$2 ;;
        --archive-sha256) archive_sha256=$2 ;;
      esac
      shift 2 ;;
    *) die "Unknown option; use --help." ;;
  esac
done
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || die "Supply --image-id sha256:<64 hex>, not a tag."
if [[ -n "$archive" || -n "$archive_sha256" ]]; then
  [[ "$archive" = /* && -f "$archive" && "$archive_sha256" =~ ^[0-9a-f]{64}$ ]] ||
    die "Supply an absolute --archive with its --archive-sha256."
fi
[[ "$EUID" -eq 0 ]] || die "Preparation requires root; no changes made."
[[ "$(uname -m)" = x86_64 ]] || die "Only x86-64 is supported."
# shellcheck source=/dev/null
source /etc/os-release
[[ "$ID" = amzn && "$VERSION_ID" = 2023 ]] || die "Only Amazon Linux 2023 is supported."
for unit in product-factory-qa.service product-factory-qa-apps.service; do
  if systemctl is-active --quiet "$unit"; then
    die "Refusing preparation on an active QA host."
  fi
done
/usr/bin/python3 -I - <<'PY'
from pathlib import Path
for entry in Path('/proc').iterdir():
    if not entry.name.isdecimal():
        continue
    try:
        arguments = (entry / 'cmdline').read_bytes().split(b'\0')
    except FileNotFoundError:
        continue
    if any(Path(argument.decode(errors='replace')).name in {
        'reusable-worker-main.ts', 'qa-worker-main.ts', 'qa-session-worker-main.ts',
        'software-worker-main.ts',
    } for argument in arguments):
        raise SystemExit('An existing Factory invocation is active.')
PY

prefix=/opt/product-factory-qa/host
# Never repair an untrusted installation by recursively changing ownership.
for destination in /opt /opt/product-factory-qa "$prefix" "$prefix/bin" "$prefix/bin/node" \
  "$prefix/app-packages" "$prefix/app-packages/node_modules" /var/lib/product-factory-qa; do
  [[ ! -L "$destination" ]] || die "Refusing a symlinked runtime destination."
  if [[ -e "$destination" ]]; then
    # stat only: a missing helper must never turn this check into a pass.
    owner_mode=$(stat -c '%u %a' "$destination") || die "Cannot inspect a runtime destination."
    [[ "${owner_mode%% *}" = 0 ]] && (( (8#${owner_mode##* } & 8#022) == 0 )) ||
      die "Runtime destinations must be root-owned and not group/world-writable."
  fi
done

dnf install -y docker python3 awscli-2 openssl libstdc++
systemctl enable --now docker.service
docker=(/usr/bin/docker)
if [[ -n "$archive" ]]; then
  printf '%s  %s\n' "$archive_sha256" "$archive" | sha256sum --check --strict --quiet ||
    die "Image archive does not match its publication receipt."
  "${docker[@]}" load --quiet --input "$archive" >/dev/null
fi
inspected=$("${docker[@]}" image inspect --format '{{.Id}} {{.Os}} {{.Architecture}}' "$image_id" 2>/dev/null) ||
  die "Runner image is not loaded."
[[ "$inspected" = "$image_id linux amd64" ]] || die "Runner image is not the expected linux/amd64 image."

tmp=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then "${docker[@]}" rm --force "$container" >/dev/null 2>&1 || true; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
container=$("${docker[@]}" create --pull never --network none "$image_id" /bin/true)
"${docker[@]}" cp "$container:/usr/local/bin/node" "$tmp/node"
mkdir "$tmp/node_modules"
for package in dotenv valibot; do
  # pnpm links each package into its store; copy the resolved package.
  "${docker[@]}" cp --follow-link "$container:/app/node_modules/$package" "$tmp/node_modules/$package"
done
chown -R root:root "$tmp"
chmod -R u+rwX,go+rX,go-w "$tmp"
chmod 755 "$tmp/node"
# Prove the copied Node runs on this AL2023 host and the packages match the
# root app helper's pins before replacing anything.
[[ "$("$tmp/node" --version)" = v22.21.1 ]] || die "Image Node is not the pinned release."
/usr/bin/python3 -I - "$tmp/node_modules" <<'PY' || die "Image app packages differ from the app helper pins."
import json, sys
for name, version in (("dotenv", "17.3.1"), ("valibot", "1.5.0")):
    with open(sys.argv[1] + "/" + name + "/package.json") as stream:
        if json.load(stream).get("version") != version:
            raise SystemExit(1)
PY

install -d -m 755 "$prefix" "$prefix/bin" "$prefix/app-packages" "$prefix/app-packages/node_modules"
# The installer creates the scratch root inside this root-managed parent.
install -d -m 755 -o root -g root /var/lib/product-factory-qa
install -m 755 "$tmp/node" "$prefix/bin/node"
for package in dotenv valibot; do
  rm -rf -- "$prefix/app-packages/node_modules/$package"
  cp -R "$tmp/node_modules/$package" "$prefix/app-packages/node_modules/$package"
done
printf '%s\n' "QA runner host prepared for $image_id. Next: install-qa-worker-service.py --runner-image $image_id, then run the installed runner's check phase."
