#!/usr/bin/env bash
# Factory owns application selection. Provisioning owns disk preparation, never this service.
set -Eeuo pipefail
umask 077
# Provider, Docker and runtime errors may contain private configuration. Emit fixed codes only.
exec 2>/dev/null
state=/etc/factory/deployment
service=factory-coordinator.service
container=factory-coordinator
installed=/usr/local/lib/factory/deploy-host.sh
previous=''
switched=0
admission=0
migration_from=''
migration_backup=''
migration_backup_ready=0
migration_phase=preflight
# Optional operator console: same image digest, its own private env file, behind Caddy.
panel_env=/etc/factory/control-panel.env
panel_github_file=/etc/factory/github-app.json
panel=factory-control-panel
panel_tls=factory-control-panel-tls
panel_host=''
# Official caddy:2.11.7 multi-arch index. Certificates persist outside the SQLite volume.
caddy_image=docker.io/library/caddy@sha256:685ae3d7c34d9b5f8caeddc5d14051db7bbd88ff1f5a2fa0c16bd8ca328fb7af
caddy_root=/var/lib/factory-caddy
# Git pushes and PRs use gh's login in this directory (mounted into the coordinator).
github_dir=/etc/factory/github
github_token_lock=/run/lock/factory-github-app-token.lock

receipt() { printf 'FACTORY_DEPLOY={"status":"%s"}\n' "$1"; }
fail() { receipt "$1"; exit 1; }
trap 'fail unexpected-preflight-failure' ERR
private_file() {
  [[ -f "$1" && ! -L "$1" && "$(stat -c %u:%a "$1")" == 0:600 ]]
}
immutable() { [[ "$1" =~ ^[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}$ ]]; }
# Docker env files are data, not shell. Reject ambiguous/duplicate deployment TLS
# settings rather than evaluating quotes, substitutions or bare inherited names.
worker_configuration() {
  local line name value octet address configured=0
  local -a octets
  declare -A settings=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -n "$line" && "$line" != \#* ]] || continue
    name="${line%%=*}"
    case "$name" in
      FACTORY_WORKER_HTTPS_PORT|FACTORY_WORKER_HTTPS_HOST|FACTORY_WORKER_HTTPS_BIND_IP|FACTORY_WORKER_TLS_CERT_PATH|FACTORY_WORKER_TLS_KEY_PATH)
        [[ "$line" == *=* && -z "${settings[$name]+present}" ]] || fail worker-https-configuration
        value="${line#*=}"
        [[ -n "$value" && "$value" != *[[:space:]\'\"]* ]] || fail worker-https-configuration
        settings["$name"]="$value"
        configured=1
        ;;
    esac
  done < /etc/factory/runtime.env
  worker_publish=()
  worker_env=()
  worker_port="${settings[FACTORY_WORKER_HTTPS_PORT]:-}"
  worker_cert="${settings[FACTORY_WORKER_TLS_CERT_PATH]:-}"
  worker_key="${settings[FACTORY_WORKER_TLS_KEY_PATH]:-}"
  address="${settings[FACTORY_WORKER_HTTPS_BIND_IP]:-}"
  if [[ "$configured" == 0 ]]; then return; fi
  [[ "$worker_port" =~ ^[1-9][0-9]{0,4}$ ]] || fail worker-https-port
  (( worker_port <= 65535 && worker_port != 3210 && worker_port != 3211 && worker_port != 3213 )) || fail worker-https-port
  [[ "${settings[FACTORY_WORKER_HTTPS_HOST]:-127.0.0.1}" == 127.0.0.1 ||
     "${settings[FACTORY_WORKER_HTTPS_HOST]:-}" == 0.0.0.0 ]] || fail worker-https-host
  for value in "$worker_cert" "$worker_key"; do
    [[ "$value" =~ ^/etc/factory/tls/[a-zA-Z0-9_./-]+$ &&
       "$value" != *'/../'* && "$value" != */.. &&
       "$value" != *'/./'* && "$value" != */. &&
       "$value" != *'//'* && "$value" != */ ]] || fail worker-tls-path
  done
  [[ "$worker_cert" != "$worker_key" ]] || fail worker-tls-path
  [[ "$address" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail worker-https-bind-ip
  IFS=. read -r -a octets <<< "$address"
  for octet in "${octets[@]}"; do
    [[ "$octet" =~ ^(0|[1-9][0-9]{0,2})$ ]] || fail worker-https-bind-ip
    (( octet <= 255 )) || fail worker-https-bind-ip
  done
  [[ "${octets[0]}" == 10 ||
     ( "${octets[0]}" == 172 && "${octets[1]}" -ge 16 && "${octets[1]}" -le 31 ) ||
     ( "${octets[0]}" == 192 && "${octets[1]}" == 168 ) ]] || fail worker-https-bind-ip
  command -v ip >/dev/null || fail worker-https-bind-ip
  ip -4 -o address show scope global |
    awk -v address="$address" '$3 == "inet" { split($4, parts, "/"); if (parts[1] == address) found=1 } END { exit !found }' ||
    fail worker-https-bind-ip
  # Provision runtime.env from the coordinator's assigned private address (for
  # example Terraform output), never 0.0.0.0 or a public IP. Docker's bridge
  # requires a separate in-container wildcard bind, not the host's private IP.
  worker_publish=(-p "$address:$worker_port:$worker_port")
  worker_env=(-e FACTORY_WORKER_HTTPS_HOST=0.0.0.0)
}
tls_mount_file() {
  local path="$1" host target source='' candidate count=0 i
  for ((i=0; i<${#tls_targets[@]}; i++)); do
    target="${tls_targets[i]}"
    host="${tls_sources[i]}"
    if [[ "$path" == "$target" || "$path" == "$target/"* ]]; then
      candidate="$host${path#"$target"}"
      source="$candidate"
      count=$((count + 1))
    fi
  done
  [[ "$count" == 1 && -f "$source" && ! -L "$source" &&
     "$(realpath -e "$source")" == "$source" ]] || fail worker-tls-mount
  # The image runs as UID/GID 1000. No world access, group writes, or root-only
  # unreadable keys; read-only Docker mounts preserve these host permissions.
  case "$(stat -c %u:%g:%a "$source")" in
    1000:*:400|1000:*:600|0:1000:440|0:1000:640) ;;
    *) fail worker-tls-permissions ;;
  esac
}
preflight() {
  [[ ! -e "$state/configuration-pending" && ! -L "$state/configuration-pending" ]] ||
    fail runtime-configuration-incomplete
  [[ "$EUID" == 0 && "$(uname -m)" == x86_64 ]] || fail host-platform
  grep -Eq '^(ID=amzn|ID="amzn")$' /etc/os-release || fail host-os
  grep -Eq '^(VERSION_ID=2023|VERSION_ID="2023")$' /etc/os-release || fail host-os
  systemctl is-active --quiet factory-host-prepare.service || fail host-preparation
  private_file /etc/factory/host.env || fail host-configuration
  volume_serial="$(sed -n 's/^FACTORY_VOLUME_SERIAL=//p' /etc/factory/host.env)"
  if [[ "$volume_serial" =~ ^\'(vol[a-z0-9]+)\'$ ]]; then
    volume_serial="${BASH_REMATCH[1]}"
  fi
  [[ "$volume_serial" =~ ^vol[a-z0-9]+$ ]] || fail host-volume-identity
  [[ "$(findmnt -n -o TARGET --target /var/lib/factory)" == /var/lib/factory ]] || fail data-mount
  [[ "$(findmnt -n -o FSTYPE --target /var/lib/factory)" == xfs ]] || fail data-filesystem
  source="$(findmnt -n -o SOURCE --target /var/lib/factory)"
  [[ "$(lsblk -dn -o SERIAL "$source")" == "$volume_serial" ]] || fail data-volume
  private_file /etc/factory/runtime.env || fail runtime-configuration
  private_file /etc/factory/mounts.conf || fail runtime-mounts
  worker_configuration
  mounts=()
  tls_mounts=()
  tls_sources=()
  tls_targets=()
  while read -r host target access extra; do
    [[ -n "${host:-}" && "$host" != \#* ]] || continue
    [[ "$host" =~ ^/[a-zA-Z0-9_./-]+$ && -e "$host" &&
       "$target" =~ ^/[a-zA-Z0-9_./-]+$ && "$target" != /var/lib/factory &&
       "$target" != /var/lib && "$target" != /var && "$target" != / &&
       "$target" != /var/lib/factory/* && -z "${extra:-}" ]] || fail runtime-mount
    [[ "$access" == ro || "$access" == rw ]] || fail runtime-mount-access
    [[ "$target" != *'/../'* && "$target" != */.. && "$target" != *'/./'* ]] || fail runtime-mount-path
    case "$target" in
      /app/agents|/app/agents/*) [[ "$access" == ro ]] || fail role-mount-readonly ;;
      /etc/factory/tls|/etc/factory/tls/*)
        [[ "$access" == ro ]] || fail worker-tls-readonly
        [[ "$(realpath -e "$host")" == "$host" && "$target" != *'//'* &&
           "$target" != */ && "$target" != */. ]] || fail worker-tls-mount
        for existing in "${tls_targets[@]}"; do
          [[ "$target" != "$existing" && "$target" != "$existing/"* &&
             "$existing" != "$target/"* ]] || fail worker-tls-mount
        done
        if [[ -d "$host" ]]; then
          case "$(stat -c %u:%g:%a "$host")" in
            1000:*:500|1000:*:700|0:1000:550|0:1000:750) ;;
            *) fail worker-tls-permissions ;;
          esac
        fi
        tls_sources+=("$host")
        tls_targets+=("$target")
        ;;
      /home/node/.codex|/home/node/.codex/*|/home/node/.config/gh|/home/node/.config/gh/*|/workspaces|/workspaces/*) ;;
      *) fail runtime-mount-destination ;;
    esac
    option="type=bind,source=$host,target=$target"
    [[ "$access" != ro ]] || option="$option,readonly"
    mounts+=(--mount "$option")
    case "$target" in /etc/factory/tls|/etc/factory/tls/*) tls_mounts+=(--mount "$option") ;; esac
  done < /etc/factory/mounts.conf
  if [[ -n "$worker_port" ]]; then
    tls_mount_file "$worker_cert"
    tls_mount_file "$worker_key"
  fi
}
# Absent file: panel not configured (status 0, empty host). Present: a private Docker
# env file with only the panel's keys, loopback API origin, and the coordinator's token.
panel_configuration() {
  local line name value token='' url secret key
  declare -A settings=()
  panel_host=''
  panel_github=()
  [[ -e "$panel_env" || -L "$panel_env" ]] || return 0
  private_file "$panel_env" || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -n "$line" && "$line" != \#* ]] || continue
    name="${line%%=*}"
    value="${line#*=}"
    case "$name" in
      FACTORY_UI_URL|FACTORY_UI_GOOGLE_CLIENT_ID|FACTORY_UI_GOOGLE_CLIENT_SECRET|FACTORY_UI_SESSION_SECRET|FACTORY_API_ORIGIN|FACTORY_CONTROL_PLANE_TOKEN|FACTORY_UI_DEMO|FACTORY_GITHUB_ORGANIZATION|FACTORY_OPERATOR_EMAIL_DOMAIN) ;;
      *) return 1 ;;
    esac
    [[ "$line" == *=* && -z "${settings[$name]+present}" && "$value" =~ ^[A-Za-z0-9_.:/+=~-]+$ ]] || return 1
    settings["$name"]="$value"
  done < "$panel_env"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ "$line" == FACTORY_CONTROL_PLANE_TOKEN=* ]] || continue
    [[ -z "$token" ]] || return 1
    token="${line#*=}"
  done < /etc/factory/runtime.env
  url="${settings[FACTORY_UI_URL]:-}"
  secret="${settings[FACTORY_UI_SESSION_SECRET]:-}"
  key="${settings[FACTORY_CONTROL_PLANE_TOKEN]:-}"
  [[ "${settings[FACTORY_API_ORIGIN]:-}" == http://127.0.0.1:3213 &&
     "${settings[FACTORY_UI_DEMO]:-0}" == 0 &&
     -n "${settings[FACTORY_UI_GOOGLE_CLIENT_ID]:-}" &&
     -n "${settings[FACTORY_UI_GOOGLE_CLIENT_SECRET]:-}" &&
     ${#secret} -ge 32 && ${#key} -ge 32 && "$secret" != "$key" && "$token" == "$key" ]] || return 1
  [[ "$url" =~ ^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)$ ]] || return 1
  panel_host="${BASH_REMATCH[1]}"
  if [[ -e "$panel_github_file" || -L "$panel_github_file" ]]; then
    [[ -f "$panel_github_file" && ! -L "$panel_github_file" &&
       "$(realpath -e "$panel_github_file")" == "$panel_github_file" &&
       "$(stat -c %u:%g:%a:%h "$panel_github_file")" == 1000:1000:400:1 ]] || return 1
    panel_github=(
      --mount "type=bind,source=$panel_github_file,target=/run/secrets/factory-github-app.json,readonly"
      -e FACTORY_GITHUB_APP_CREDENTIALS_FILE=/run/secrets/factory-github-app.json
    )
  fi
}
stop_panel() { docker rm -f "$panel" "$panel_tls" >/dev/null || true; }
github_hosts() {
  local hosts="$github_dir/hosts.yml"
  printf '%s' "$1" > "$hosts.tmp" &&
    chown 1000:1000 "$hosts.tmp" && chmod 600 "$hosts.tmp" && mv -f "$hosts.tmp" "$hosts"
}
# With the app bundle installed, Factory publishes as the GitHub App. A throwaway
# image-user container that mounts only the read-only bundle mints a one-hour installation
# token for FACTORY_GITHUB_ORGANIZATION (read from runtime.env; no other setting is
# passed); the key never enters the coordinator or agent shells. There is no
# fallback: on failure a non-installation (personal) token is removed from gh's login,
# so pushes fail visibly instead of publishing under a person's identity.
github_app_token() {
  local selected output='' code=github-app-token organization=''
  [[ -e "$panel_github_file" || -L "$panel_github_file" ]] || return 0
  [[ -d "$github_dir" && ! -L "$github_dir" ]] || return 0
  exec 8>"$github_token_lock"
  flock -w 60 8 || return 1
  selected="$(cat "$state/selected")" || selected=''
  if immutable "$selected" && [[ -f "$panel_github_file" && ! -L "$panel_github_file" &&
       "$(stat -c %u:%g:%a:%h "$panel_github_file")" == 1000:1000:400:1 ]]; then
    organization="$(sed -n 's/^FACTORY_GITHUB_ORGANIZATION=//p' /etc/factory/runtime.env 2>/dev/null | tail -n 1)"
    output="$(docker run --rm --platform linux/amd64 --user 1000:1000 --read-only \
      --cap-drop ALL --security-opt no-new-privileges \
      ${organization:+-e "FACTORY_GITHUB_ORGANIZATION=$organization"} \
      --mount "type=bind,source=$panel_github_file,target=/run/secrets/factory-github-app.json,readonly" \
      "$selected" node src/deployment/github-app-token.ts)" || true
  fi
  # Installation tokens are opaque: ghs_ and a safe alphabet, not a fixed length.
  if [[ "$output" =~ ^\{\"token\":\"(ghs_[A-Za-z0-9_.-]{20,})\",\"expiresAt\":\"[0-9T:.Z-]+\"\}$ ]] &&
     ((${#BASH_REMATCH[1]} <= 1024)) &&
     github_hosts "github.com:
    oauth_token: \"${BASH_REMATCH[1]}\"
    git_protocol: https
"; then
    printf 'FACTORY_GITHUB_APP_TOKEN={"status":"refreshed"}\n'
    flock -u 8
    return 0
  fi
  [[ "$output" =~ ^\{\"error\":\"(github-app-[a-z-]+)\"\}$ ]] && code="${BASH_REMATCH[1]}"
  if ! grep -qE '^    oauth_token: "ghs_' "$github_dir/hosts.yml"; then
    github_hosts 'github.com:
    git_protocol: https
' || true
  fi
  printf 'FACTORY_GITHUB_APP_TOKEN={"status":"%s"}\n' "$code"
  flock -u 8
  return 1
}
panel_image() {
  docker run --rm --network none --platform linux/amd64 "$1" test -f /opt/factory-control-panel/client/server.js
}
# Host networking: the panel binds 127.0.0.1:3100 and reaches the coordinator's
# loopback-published control plane; only Caddy listens publicly (80/443).
start_panel() {
  stop_panel
  [[ -n "$panel_host" ]] || return 0
  panel_image "$1" &&
    install -d -m 700 "$caddy_root" "$caddy_root/data" &&
    printf '{\n\tadmin off\n\tpersist_config off\n}\n%s {\n\treverse_proxy 127.0.0.1:3100\n}\n' \
      "$panel_host" > "$caddy_root/Caddyfile" &&
    docker run -d --init --name "$panel" --platform linux/amd64 --restart on-failure:5 \
      --network host --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
      --env-file "$panel_env" -e NODE_ENV=production -e HOSTNAME=127.0.0.1 -e PORT=3100 \
      "${panel_github[@]}" \
      -e NEXT_TELEMETRY_DISABLED=1 --workdir /opt/factory-control-panel/client \
      "$1" node server.js >/dev/null &&
    docker run -d --name "$panel_tls" --platform linux/amd64 --restart on-failure:5 \
      --network host --cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges \
      --read-only --tmpfs /config --tmpfs /tmp \
      --mount "type=bind,source=$caddy_root/Caddyfile,target=/etc/caddy/Caddyfile,readonly" \
      --mount "type=bind,source=$caddy_root/data,target=/data" "$caddy_image" >/dev/null
}
dependencies() {
  command -v docker >/dev/null || fail docker-missing
  command -v aws >/dev/null || fail aws-cli-missing
  [[ "$(aws --version)" == aws-cli/2.* ]] || fail aws-cli-version
  docker info >/dev/null || fail docker-unavailable
}
install_dependencies() {
  local packages=()
  command -v docker >/dev/null || packages+=(docker)
  command -v aws >/dev/null || packages+=(awscli-2)
  if (( ${#packages[@]} )); then
    command -v dnf >/dev/null || fail dependency-installer-missing
    # AL2023 owns host package versions. Never upgrade an existing CLI or daemon.
    dnf install -y "${packages[@]}" >/dev/null || fail dependency-install
  fi
  systemctl enable docker.service >/dev/null || fail docker-enable
  # start is a no-op for an already running daemon; never restart existing Docker.
  systemctl start docker.service >/dev/null || fail docker-start
  dependencies
}
image_check() {
  docker run --rm --network none --platform linux/amd64 "$1" node src/deployment/image-check.ts fingerprint
}
database_check() {
  docker run --rm --network none --platform linux/amd64 \
    --mount type=bind,source=/var/lib/factory,target=/var/lib/factory,readonly \
    "$1" node src/deployment/image-check.ts database >/dev/null
}
worker_tls_check() {
  [[ -n "$worker_port" ]] || return 0
  # Validate with the actual immutable image and runtime UID, before drain and on
  # every restart/rollback. No networking, private file output, or key generation.
  docker run --rm --network none --platform linux/amd64 --user 1000:1000 \
    --env-file /etc/factory/runtime.env "${tls_mounts[@]}" \
    "$1" node --input-type=module -e '
      import {readFileSync} from "node:fs";
      import {X509Certificate, createPrivateKey} from "node:crypto";
      import {isIP} from "node:net";
      import {createSecureContext} from "node:tls";
      const cert = readFileSync(process.env.FACTORY_WORKER_TLS_CERT_PATH);
      const key = readFileSync(process.env.FACTORY_WORKER_TLS_KEY_PATH);
      const leaf = new X509Certificate(cert);
      const now = Date.now();
      if (Date.parse(leaf.validFrom) > now || Date.parse(leaf.validTo) <= now ||
          leaf.ca || !leaf.checkPrivateKey(createPrivateKey(key)) ||
          process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") process.exit(1);
      createSecureContext({cert, key});
      if (process.env.FACTORY_WORKER_URL) {
        const url = new URL(process.env.FACTORY_WORKER_URL);
        if (url.protocol !== "https:" || url.username || url.password ||
            url.pathname !== "/" || url.search || url.hash ||
            Number(url.port || 443) !== Number(process.env.FACTORY_WORKER_HTTPS_PORT) ||
            !(isIP(url.hostname) ? leaf.checkIP(url.hostname) :
              leaf.checkHost(url.hostname, {subject: "never"}))) process.exit(1);
      }
    ' >/dev/null || fail worker-tls-configuration
}
control() {
  docker exec "$container" node --input-type=module -e '
    const [method, requirement] = process.argv.slice(1);
    const r = await fetch("http://127.0.0.1:3211/drain", {method, signal: AbortSignal.timeout(2000)});
    if (r.status !== 200) process.exit(1);
    const s = await r.json();
    if (typeof s.draining !== "boolean" || typeof s.ready !== "boolean") process.exit(1);
    if (requirement === "ready" && (!s.draining || !s.ready)) process.exit(1);
    if (requirement === "resumed" && s.draining) process.exit(1);
  ' "$1" "${2:-}" >/dev/null
}
health() {
  control GET ready &&
    docker exec "$container" node --input-type=module -e '
      const r = await fetch("http://127.0.0.1:3210/tasks/absent", {signal: AbortSignal.timeout(2000)});
      if (r.status !== 404) process.exit(1);
      if (process.env.FACTORY_WORKER_HTTPS_PORT) {
        const {readFileSync} = await import("node:fs");
        const {X509Certificate} = await import("node:crypto");
        const {connect} = await import("node:tls");
        const cert = readFileSync(process.env.FACTORY_WORKER_TLS_CERT_PATH);
        const expected = new X509Certificate(cert).fingerprint256;
        const socket = connect({
          host: "127.0.0.1",
          port: Number(process.env.FACTORY_WORKER_HTTPS_PORT),
          ca: cert,
          allowPartialTrustChain: true,
          rejectUnauthorized: true,
          // Pin the provisioned leaf for this container-local health handshake.
          // Workers still verify their own trusted CA and coordinator DNS SAN.
          checkServerIdentity: (_host, peer) =>
            peer.fingerprint256 === expected ? undefined : new Error("Worker certificate mismatch"),
        });
        socket.setTimeout(2000, () => socket.destroy(new Error("Worker TLS timeout")));
        socket.once("error", () => process.exit(1));
        socket.once("secureConnect", () => socket.destroy());
      }
    ' >/dev/null
}
wait_health() {
  local deadline=$((SECONDS + 30))
  until health; do
    (( SECONDS < deadline )) || return 1
    sleep 1
  done
}
persist_state() {
  # Flush the new bytes before rename, then flush the filesystem containing its directory.
  # Never issue the following consequential action if either durability barrier fails.
  printf '%s\n' "$2" > "$state/$1.new" &&
    sync -f "$state/$1.new" &&
    mv "$state/$1.new" "$state/$1" &&
    sync -f "$state"
}
select_image() { persist_state selected "$1"; }
stage() { persist_state stage "$1"; }
resume() {
  # This is the single admission owner for deploy, restoration, and supervisor restart.
  stage resume-uncertain && control DELETE resumed && stage healthy
}
migration_helper() {
  local mode="$1" access="${2-readonly}"
  local -a backup_mount=()
  [[ -z "$migration_backup" ]] || backup_mount=(--mount "type=bind,source=$migration_backup,target=/factory-backup${access:+,readonly}")
  docker run --rm --name factory-migration --network none --platform linux/amd64 --user 0:0 \
    --mount "type=bind,source=/var/lib/factory,target=/var/lib/factory${access:+,readonly}" \
    "${backup_mount[@]}" "$image" node src/deployment/forward-migration.ts "$mode" "$migration_from" >/dev/null
}
migration_helper_stopped() {
  local helper_state
  # A failed/lost docker-run response is not proof that its SQLite writer exited.
  # Query the daemon successfully; an absent or exited exact-name helper is safe.
  helper_state="$(docker container ls -a --filter name=^/factory-migration$ --format '{{.State}}')" &&
    [[ -z "$helper_state" || "$helper_state" == exited ]]
}
coordinator_stopped() {
  local running
  if running="$(docker inspect --format '{{.State.Running}}' "$container")"; then
    [[ "$running" == false ]]
  else
    # An absent container is stopped, but only when the daemon itself answered.
    docker info >/dev/null
  fi
}
migration_stopped() {
  ! systemctl is-active --quiet "$service" && coordinator_stopped && migration_helper_stopped
}
migration_database_files() {
  local path
  for path in /var/lib/factory/factory.sqlite{,-wal,-shm,-journal}; do
    [[ ! -L "$path" && ( ! -e "$path" || -f "$path" ) ]] || return 1
  done
  [[ -f /var/lib/factory/factory.sqlite &&
     ! -e /var/lib/factory/factory.sqlite.restore &&
     ! -L /var/lib/factory/factory.sqlite.restore ]]
}
migration_recover() {
  # This path never guesses after a resume attempt or an unverified backup.
  receipt "migration-failed-$migration_phase"
  if [[ "$admission" != 0 ]]; then
    receipt migration-resume-uncertain
    exit 1
  fi
  stage migration-held || { receipt migration-hold-uncertain; exit 1; }
  systemctl stop "$service" && migration_stopped ||
    { receipt migration-stop-uncertain; exit 1; }
  [[ "$migration_backup_ready" == 1 ]] ||
    { receipt migration-backup-unverified-held; exit 1; }
  # Runtime configuration was not changed by this slice. An external change
  # invalidates automatic restoration rather than overwriting the operator's work.
  cmp -s /etc/factory/runtime.env "$migration_backup/runtime.env" &&
    cmp -s /etc/factory/mounts.conf "$migration_backup/mounts.conf" &&
    cmp -s /etc/systemd/system/"$service" "$migration_backup/service" &&
    migration_database_files ||
    { receipt migration-restore-precondition-held; exit 1; }
  # Never attach the candidate WAL to the old standalone backup. Stop proof above
  # is mandatory; remove sidecars only after a replacement file is durably staged.
  install -o 1000 -g 1000 -m 600 "$migration_backup/factory.sqlite" /var/lib/factory/factory.sqlite.restore &&
    sync -f /var/lib/factory/factory.sqlite.restore &&
    rm -f /var/lib/factory/factory.sqlite-wal /var/lib/factory/factory.sqlite-shm /var/lib/factory/factory.sqlite-journal &&
    mv /var/lib/factory/factory.sqlite.restore /var/lib/factory/factory.sqlite &&
    sync -f /var/lib/factory &&
    migration_helper restored &&
    database_check "$previous" &&
    install -m 700 "$migration_backup/deploy-host.sh" "$installed" &&
    sync -f "$installed" &&
    select_image "$previous" &&
    stage verify &&
    systemctl reset-failed "$service" &&
    systemctl start "$service" &&
    wait_health ||
    {
      stage migration-held || { receipt migration-hold-uncertain; exit 1; }
      systemctl stop "$service" && migration_stopped ||
        { receipt migration-stop-uncertain; exit 1; }
      receipt migration-restore-unverified-held
      exit 1
    }
  admission=1
  resume || { receipt migration-rollback-resume-uncertain; exit 1; }
  start_panel "$previous" || true
  receipt migration-restored-previous-pre-resume
  exit 1
}
migration_deploy() {
  # Snapshot private selection/configuration before changing any deployment file.
  private_file "$state/selected" && private_file "$state/stage" &&
    [[ -f "$installed" && ! -L "$installed" &&
     "$(stat -c %u:%a "$installed")" == 0:700 &&
     -f /etc/systemd/system/"$service" && ! -L /etc/systemd/system/"$service" ]] ||
    fail migration-deployment-files
  migration_backup="$(mktemp -d "$state/migration-backup-XXXXXXXX")"
  chmod 700 "$migration_backup"
  install -m 600 /etc/factory/runtime.env "$migration_backup/runtime.env"
  install -m 600 /etc/factory/mounts.conf "$migration_backup/mounts.conf"
  install -m 600 /etc/systemd/system/"$service" "$migration_backup/service"
  install -m 600 "$installed" "$migration_backup/deploy-host.sh"
  install -m 600 "$state/selected" "$migration_backup/selected"
  install -m 600 "$state/stage" "$migration_backup/stage"
  sync -f "$migration_backup"
  persist_state migration-backup "$migration_backup"
  trap recover ERR
  stage migration-held
  systemctl stop "$service"
  migration_stopped
  migration_database_files
  migration_phase=backup
  migration_helper backup ''
  sync -f "$migration_backup"
  migration_backup_ready=1
  persist_state migration-backup-ready "$migration_backup"
  migration_phase=migrate
  migration_helper migrate ''
  # The private backup requires a root helper. Preserve the application's access
  # if SQLite leaves root-owned WAL/SHM sidecars after this isolated open.
  migration_database_files
  for path in /var/lib/factory/factory.sqlite{,-wal,-shm,-journal}; do
    [[ ! -e "$path" ]] || chown 1000:1000 "$path"
  done
  sync -f /var/lib/factory
  migration_phase=candidate-database
  database_check "$image"
  migration_phase=install-helper
  install -m 700 "$0" "$installed"
  sync -f "$installed"
  select_image "$image"
  stage verify
  migration_phase=start
  systemctl reset-failed "$service"
  systemctl start "$service"
  migration_phase=health
  wait_health
  migration_phase=post-start-database
  database_check "$image"
  # Set the boundary before even attempting resume, including a failed intent flush.
  admission=1
  migration_phase=resume
  resume
  start_panel "$image" || { receipt healthy-control-panel-start-failed; exit 1; }
  receipt healthy
}
recover() {
  trap - ERR
  if [[ "${mode:-}" == migrate ]]; then
    migration_recover
  fi
  if [[ "$switched" == 1 && "$admission" == 0 && -n "$previous" ]]; then
    systemctl stop "$service" || { receipt rollback-stop-failed; exit 1; }
    if database_check "$previous"; then
      select_image "$previous"
      stage verify
      systemctl reset-failed "$service"
      systemctl start "$service"
      if wait_health; then
        resume || { receipt rollback-resume-uncertain; exit 1; }
        start_panel "$previous" || true
        receipt restored-previous-pre-admission
        exit 1
      fi
    fi
    receipt rollback-unavailable
  else
    receipt deployment-failed-manual-recovery
  fi
  exit 1
}

case "${1:-}" in
  serve)
    exec 9>&-
    preflight
    dependencies
    # A broken panel file never blocks the coordinator; the panel just stays down.
    panel_configuration || panel_host=''
    boot_stage="$(cat "$state/stage")"
    exec 9>/run/lock/factory-deployment.lock
    case "$boot_stage" in
      healthy)
        # Startup admission and replacement use the same exclusive owner. Re-read state
        # after acquiring it; a previously cached healthy stage is not permission to resume.
        flock -n 9 || fail deployment-locked
        [[ "$(cat "$state/stage")" == healthy ]] || fail incomplete-deployment
        ;;
      verify)
        # The deployer holds this lock while awaiting the paused candidate's health.
        # Taking it here would deadlock; absence of an owner must fail closed instead.
        if flock -n 9; then
          flock -u 9
          fail verification-without-deployment-owner
        else
          lock_status="$?"
          [[ "$lock_status" == 1 ]] || fail deployment-lock-unavailable
        fi
        [[ "$(cat "$state/stage")" == verify ]] || fail incomplete-deployment
        ;;
      *) fail incomplete-deployment ;;
    esac
    selected="$(cat "$state/selected")"
    immutable "$selected" || fail selected-image
    if [[ "$boot_stage" == healthy ]]; then
      database_check "$selected" || fail restart-database-mismatch
    fi
    worker_tls_check "$selected"
    # A GitHub failure never blocks the coordinator; publication just fails until refreshed.
    github_app_token || true
    if docker inspect "$container" >/dev/null; then
      [[ "$(docker inspect --format '{{.State.Running}}' "$container")" == false ]] || fail existing-running-container
      docker rm "$container" >/dev/null
    fi
    stop_panel
    docker run -d --init --name "$container" --platform linux/amd64 \
      --env-file /etc/factory/runtime.env "${mounts[@]}" \
      --mount type=bind,source=/var/lib/factory,target=/var/lib/factory \
      -e FACTORY_DATABASE_PATH=/var/lib/factory/factory.sqlite \
      -e FACTORY_HOST=0.0.0.0 -e FACTORY_PORT=3210 \
      -e FACTORY_DEPLOY_PORT=3211 -e FACTORY_START_DRAINED=1 \
      -e FACTORY_CONTROL_PLANE_HOST=0.0.0.0 -e FACTORY_CONTROL_PLANE_PORT=3213 \
      -p 127.0.0.1:3210:3210 -p 127.0.0.1:3213:3213 \
      "${worker_publish[@]}" "${worker_env[@]}" "$selected" >/dev/null
    if [[ "$boot_stage" == healthy ]]; then
      wait_health || fail restart-health
      resume || fail restart-resume
      # Admission is open; the deployer starts the panel itself after a verify-stage boot.
      start_panel "$selected" || true
    fi
    # Only startup/admission owns the deployment lock, never the long-running Docker wait.
    exec 9>&-
    # docker wait itself succeeds even when the container failed; its output is the exit code.
    container_status="$(docker wait "$container")" || fail container-wait
    exit "$container_status"
    ;;
  deploy)
    [[ "$#" == 4 ]] || fail arguments
    image="$2"; mode="$3"; region="$4"
    immutable "$image" || fail immutable-image
    [[ "$mode" == first-install || "$mode" == restore-host || "$mode" == replace || "$mode" == migrate ]] || fail install-mode
    [[ "$region" =~ ^[a-z]{2}(-gov)?-[a-z]+-[0-9]+$ ]] || fail region
    exec 9>/run/lock/factory-deployment.lock
    flock -n 9 || fail deployment-locked
    preflight
    panel_configuration || fail control-panel-configuration
    if [[ "$mode" == first-install || "$mode" == restore-host ]]; then
      [[ ! -e "$state/selected" &&
         ! -e /etc/systemd/system/"$service" ]] || fail existing-installation
      if [[ "$mode" == first-install ]]; then
        [[ ! -e /var/lib/factory/factory.sqlite ]] || fail existing-installation
      else
        [[ -f /var/lib/factory/factory.sqlite && ! -L /var/lib/factory/factory.sqlite ]] ||
          fail restore-database-required
      fi
      # Refuse a visible existing container before package/service changes; recheck
      # after starting Docker too, since a stopped daemon cannot reveal containers.
      if command -v docker >/dev/null; then
        ! docker inspect "$container" >/dev/null || fail existing-container
      fi
      install_dependencies
      ! docker inspect "$container" >/dev/null || fail existing-container
    else
      dependencies
      [[ -f "$state/selected" && "$(cat "$state/stage")" == healthy ]] || fail replacement-state
      previous="$(cat "$state/selected")"
      immutable "$previous" || fail selected-image
      systemctl is-active --quiet "$service" || fail replacement-service
      [[ "$(docker inspect --format '{{.Config.Image}}' "$container")" == "$previous" ]] || fail replacement-image
    fi
    auth="$(mktemp -d /run/factory-ecr-XXXXXXXX)"
    trap 'rm -rf -- "$auth"' EXIT
    registry="${image%%/*}"
    if [[ "$registry" =~ ^[0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$ ]]; then
      [[ "${BASH_REMATCH[1]}" == "$region" ]] || fail ecr-region
      aws ecr get-login-password --region "$region" |
        docker --config "$auth" login --username AWS --password-stdin "$registry" >/dev/null || fail ecr-auth
    fi
    docker --config "$auth" pull --platform linux/amd64 "$image" >/dev/null || fail image-pull
    [[ "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" == linux/amd64 ]] || fail image-platform
    worker_tls_check "$image"
    if [[ -n "$panel_host" ]]; then
      panel_image "$image" || fail control-panel-image
      docker pull --platform linux/amd64 "$caddy_image" >/dev/null || fail control-panel-tls-image-pull
    fi
    candidate_migrations="$(image_check "$image")"
    [[ "$candidate_migrations" =~ ^[0-9a-f]{64}$ ]] || fail image-migrations
    if [[ "$mode" == restore-host ]]; then
      # A lost host has no selected image or service. Reuse only an intact
      # retained database with exactly this image's migration inventory. The
      # read-only check runs before service installation or work admission.
      database_check "$image" || fail restore-database-mismatch
    fi
    if [[ -n "$previous" ]]; then
      if [[ "$mode" == migrate ]]; then
        # The candidate names the applied version whose inventory digest equals the
        # running image's full digest: every earlier SQL byte is unchanged, and the
        # candidate adds at least one migration after it. Anything else is refused.
        previous_migrations="$(image_check "$previous")"
        [[ "$previous_migrations" =~ ^[0-9a-f]{64}$ ]] || fail image-migrations
        migration_from="$(docker run --rm --network none --platform linux/amd64 "$image" \
          node src/deployment/forward-migration.ts forward-from "$previous_migrations")" ||
          fail migration-not-forward
        [[ "$migration_from" =~ ^[1-9][0-9]*$ ]] || fail migration-not-forward
        database_check "$previous" || fail migration-old-database-mismatch
      else
        [[ "$(image_check "$previous")" == "$candidate_migrations" ]] || fail migration-mismatch
        database_check "$image" || fail database-mismatch
      fi
      control POST || fail drain-unavailable
      deadline=$((SECONDS + 300))
      until control GET ready; do
        (( SECONDS < deadline )) || fail drain-timeout-kept-running
        sleep 1
      done
    fi
    if [[ "$mode" == migrate ]]; then
      migration_helper_stopped || fail migration-helper-uncertain
      # Nothing has changed yet: hand admission back rather than leaving Factory drained.
      migration_helper preflight || { resume || fail migration-refused-resume-uncertain; fail migration-active-or-invalid-resumed; }
      migration_deploy
      exit 0
    fi
    # The DB directory remains owned by the runtime; selection metadata is separately root-only.
    [[ "$(stat -c %u /var/lib/factory)" == 1000 ]] || chown 1000:1000 /var/lib/factory
    mkdir -p "$state" /usr/local/lib/factory
    chmod 700 "$state"
    install -m 700 "$0" "$installed"
    cat > /etc/systemd/system/"$service" <<'UNIT'
[Unit]
Description=Factory coordinator selected image
After=docker.service factory-host-prepare.service
Requires=docker.service factory-host-prepare.service
StartLimitIntervalSec=120
StartLimitBurst=3
[Service]
Type=simple
ExecStart=/usr/local/lib/factory/deploy-host.sh serve
ExecStop=/usr/bin/docker stop --time 30 factory-coordinator
# The control panel and its TLS front live and die with the coordinator.
ExecStopPost=-/usr/bin/docker rm -f factory-control-panel factory-control-panel-tls
# Node's default SIGTERM exit is 128 + 15; other failures remain failures.
SuccessExitStatus=143
Restart=always
RestartSec=5
TimeoutStopSec=45
KillMode=process
[Install]
WantedBy=multi-user.target
UNIT
    # Installation tokens last an hour; refresh well inside that window.
    cat > /etc/systemd/system/factory-github-app-token.service <<'UNIT'
[Unit]
Description=Refresh Factory's GitHub App installation token
After=docker.service
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/lib/factory/deploy-host.sh github-app-token
UNIT
    cat > /etc/systemd/system/factory-github-app-token.timer <<'UNIT'
[Unit]
Description=Refresh Factory's GitHub App installation token every 20 minutes
[Timer]
OnActiveSec=1min
OnUnitActiveSec=20min
AccuracySec=30s
[Install]
WantedBy=timers.target
UNIT
    systemctl daemon-reload
    systemctl enable "$service" >/dev/null
    systemctl enable factory-github-app-token.timer >/dev/null
    systemctl start factory-github-app-token.timer
    trap recover ERR
    # Persist uncertainty BEFORE stopping; later deployments must not guess ownership.
    stage verify
    switched=1
    systemctl stop "$service"
    select_image "$image"
    systemctl reset-failed "$service"
    systemctl start "$service"
    wait_health
    database_check "$image"
    # From here a lost response may mean work started. Never automatically image-rollback.
    admission=1
    resume
    start_panel "$image" || { receipt healthy-control-panel-start-failed; exit 1; }
    receipt healthy
    ;;
  github-app-token)
    trap - ERR
    github_app_token
    ;;
  *) fail arguments ;;
esac
