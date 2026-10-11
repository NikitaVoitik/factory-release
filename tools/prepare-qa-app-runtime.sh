#!/usr/bin/env bash
# Separate, explicit operator preparation on an idle AL2023 host.
set -euo pipefail
if [[ $(id -u) != 0 ]]; then
  echo 'App runtime preparation requires root.' >&2
  exit 1
fi
source /etc/os-release
if [[ $ID != amzn || $VERSION_ID != 2023 || $(uname -m) != x86_64 ]]; then
  echo 'Only AL2023 x86-64 is supported.' >&2
  exit 1
fi
if systemctl is-active --quiet product-factory-qa.service || systemctl is-active --quiet product-factory-qa-apps.service; then
  echo 'Refusing preparation on an active QA host.' >&2
  exit 1
fi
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
    } for argument in arguments):
        raise SystemExit('An existing Factory invocation is active.')
PY
node_bin=/opt/product-factory-qa/bin/node
if [[ ! -x $node_bin ]]; then
  echo 'Prepare the native QA worker tools first.' >&2
  exit 1
fi
dnf install -y docker
systemctl enable --now docker.service
packages=/opt/product-factory-qa/app-packages
install -d -m 755 "$packages"
npm_cli="$(dirname "$(dirname "$(readlink -f "$node_bin")")")/lib/node_modules/npm/bin/npm-cli.js"
PATH=/opt/product-factory-qa/bin:/usr/bin:/bin "$node_bin" "$npm_cli" install \
  --prefix "$packages" --ignore-scripts --no-audit --no-fund dotenv@17.3.1 valibot@1.5.0
chmod -R go-w "$packages"
printf '%s\n' 'Docker and pinned root-managed packages prepared; no QA service installed or started.'
