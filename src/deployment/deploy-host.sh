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

receipt() { printf 'FACTORY_DEPLOY={"status":"%s"}\n' "$1"; }
fail() { receipt "$1"; exit 1; }
trap 'fail unexpected-preflight-failure' ERR
private_file() {
  [[ -f "$1" && ! -L "$1" && "$(stat -c %u:%a "$1")" == 0:600 ]]
}
immutable() { [[ "$1" =~ ^[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}$ ]]; }
preflight() {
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
  # Private worker HTTPS requires a separately reviewed binding rollout; never activate it here.
  if grep -Eq '^FACTORY_WORKER_(HTTPS_PORT|TLS_CERT_PATH|TLS_KEY_PATH)=' /etc/factory/runtime.env; then
    fail worker-https-unsupported
  fi
  mounts=()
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
      /home/node/.codex|/home/node/.codex/*|/home/node/.config/gh|/home/node/.config/gh/*|/workspaces|/workspaces/*|/etc/factory/tls|/etc/factory/tls/*) ;;
      *) fail runtime-mount-destination ;;
    esac
    option="type=bind,source=$host,target=$target"
    [[ "$access" != ro ]] || option="$option,readonly"
    mounts+=(--mount "$option")
  done < /etc/factory/mounts.conf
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
recover() {
  trap - ERR
  if [[ "$switched" == 1 && "$admission" == 0 && -n "$previous" ]]; then
    systemctl stop "$service" || { receipt rollback-stop-failed; exit 1; }
    if database_check "$previous"; then
      select_image "$previous"
      stage verify
      systemctl reset-failed "$service"
      systemctl start "$service"
      if wait_health; then
        resume || { receipt rollback-resume-uncertain; exit 1; }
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
    if docker inspect "$container" >/dev/null; then
      [[ "$(docker inspect --format '{{.State.Running}}' "$container")" == false ]] || fail existing-running-container
      docker rm "$container" >/dev/null
    fi
    docker run -d --name "$container" --platform linux/amd64 \
      --env-file /etc/factory/runtime.env "${mounts[@]}" \
      --mount type=bind,source=/var/lib/factory,target=/var/lib/factory \
      -e FACTORY_DATABASE_PATH=/var/lib/factory/factory.sqlite \
      -e FACTORY_HOST=0.0.0.0 -e FACTORY_PORT=3210 \
      -e FACTORY_DEPLOY_PORT=3211 -e FACTORY_START_DRAINED=1 \
      -p 127.0.0.1:3210:3210 "$selected" >/dev/null
    if [[ "$boot_stage" == healthy ]]; then
      wait_health || fail restart-health
      resume || fail restart-resume
    fi
    # Only startup/admission owns the deployment lock, never the long-running Docker wait.
    exec 9>&-
    docker wait "$container" >/dev/null
    exit 1
    ;;
  deploy)
    [[ "$#" == 4 ]] || fail arguments
    image="$2"; mode="$3"; region="$4"
    immutable "$image" || fail immutable-image
    [[ "$mode" == first-install || "$mode" == replace ]] || fail install-mode
    [[ "$region" =~ ^[a-z]{2}(-gov)?-[a-z]+-[0-9]+$ ]] || fail region
    exec 9>/run/lock/factory-deployment.lock
    flock -n 9 || fail deployment-locked
    preflight
    if [[ "$mode" == first-install ]]; then
      [[ ! -e "$state/selected" && ! -e /var/lib/factory/factory.sqlite &&
         ! -e /etc/systemd/system/"$service" ]] || fail existing-installation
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
    candidate_migrations="$(image_check "$image")"
    [[ "$candidate_migrations" =~ ^[0-9a-f]{64}$ ]] || fail image-migrations
    if [[ -n "$previous" ]]; then
      [[ "$(image_check "$previous")" == "$candidate_migrations" ]] || fail migration-mismatch
      database_check "$image" || fail database-mismatch
      control POST || fail drain-unavailable
      deadline=$((SECONDS + 300))
      until control GET ready; do
        (( SECONDS < deadline )) || fail drain-timeout-kept-running
        sleep 1
      done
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
Restart=always
RestartSec=5
TimeoutStopSec=45
KillMode=process
[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable "$service" >/dev/null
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
    receipt healthy
    ;;
  *) fail arguments ;;
esac
