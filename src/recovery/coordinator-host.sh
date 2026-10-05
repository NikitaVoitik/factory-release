#!/usr/bin/env bash
# Invoked only by reviewed-source operator recovery; never resumes the application.
set -Eeuo pipefail
umask 077
exec 2>/dev/null
fail() { printf '{"recoveryHost":"refused","maintenanceRequired":true}\n'; exit 1; }
trap fail ERR
[[ "$EUID" == 0 && "$#" == 4 ]] || fail
action="$1"; image="$2"; source="$3"; lease="$4"
[[ "$action" == fence || "$action" == inspect || "$action" == finalize ||
   "$action" == stop-intent || "$action" == clear-intent ]] || fail
[[ "$image" =~ ^[a-z0-9][a-z0-9.:/-]*@sha256:[a-f0-9]{64}$ ]] || fail
[[ "$lease" =~ ^[a-zA-Z0-9_-]{1,128}$ && "$source" == /etc/factory/deployment/recovery-source-* ]] || fail
state=/etc/factory/deployment
service=factory-coordinator.service
container=factory-coordinator
backup="$state/qa-recovery-$lease"
exec 9>/run/lock/factory-deployment.lock
flock -n 9 || fail
private() { [[ -f "$1" && ! -L "$1" && "$(stat -c %u:%a "$1")" == 0:600 ]]; }
private "$state/selected" && private "$state/stage" || fail
[[ "$(cat "$state/selected")" == "$image" ]] || fail
expected="$(cat "$source/migration-fingerprint")"
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail
[[ "$(docker run --rm --network none --platform linux/amd64 "$image" node src/deployment/image-check.ts fingerprint)" == "$expected" ]] || fail
[[ -d /var/lib/factory && ! -L /var/lib/factory && -f /var/lib/factory/factory.sqlite && ! -L /var/lib/factory/factory.sqlite ]] || fail
[[ "$(findmnt -n -o TARGET --target /var/lib/factory)" == /var/lib/factory ]] || fail
if docker inspect "$container" >/dev/null; then
  [[ "$(docker inspect --format '{{.Config.Image}}' "$container")" == "$image" ]] || fail
fi
persist() {
  printf '%s\n' "$2" > "$state/$1.new"
  sync -f "$state/$1.new"
  mv "$state/$1.new" "$state/$1"
  sync -f "$state"
}
offline() {
  local mode="$1"
  local -a backup_mount=()
  [[ ! -d "$backup" ]] || backup_mount=(--mount "type=bind,source=$backup,target=/factory-recovery")
  # No runtime.env, credentials, network, migration, or coordinator startup.
  # WAL readers need directory writes to create/remove -wal/-shm after shutdown.
  # offline-cli opens the database readonly for every action except finalize.
  docker run --rm --name factory-qa-recovery --network none --platform linux/amd64 --user 0:0 \
    --mount "type=bind,source=$source,target=/app/src/recovery,readonly" \
    --mount "type=bind,source=/var/lib/factory,target=/var/lib/factory" \
    "${backup_mount[@]}" \
    "$image" node src/recovery/offline-cli.ts "$mode" /var/lib/factory/factory.sqlite \
    /app/src/recovery/input.json /factory-recovery/factory.sqlite
}
stopped() {
  local status pid jobs running helpers
  status="$(systemctl show "$service" -p ActiveState --value)" || return 1
  pid="$(systemctl show "$service" -p MainPID --value)" || return 1
  jobs="$(systemctl list-jobs --no-legend --no-pager)" || return 1
  running="$(docker inspect --format '{{.State.Running}}' "$container")" || return 1
  helpers="$(docker container ls --filter name=^/factory-qa-recovery$ --format '{{.ID}}')" || return 1
  [[ "$status" == inactive || "$status" == failed ]] &&
    [[ "$pid" == 0 && "$jobs" != *"$service"* && "$running" == false && -z "$helpers" ]]
}
held() {
  [[ "$(cat "$state/stage")" == operator-recovery ]] &&
    private "$state/operator-recovery" &&
    cmp -s "$state/operator-recovery" "$source/identity.json" &&
    stopped
}
if [[ "$action" == fence ]]; then
  if [[ "$(cat "$state/stage")" == healthy ]]; then
    [[ ! -e "$state/operator-recovery" && ! -L "$state/operator-recovery" && ! -e "$backup" ]] || fail
    # Read-only validation before stopping any coordinator with possibly live work.
    offline inspect >/dev/null
    # Deployment startup is fenced before shutdown; failures never restore healthy.
    persist stage operator-recovery
    install -m 600 "$source/identity.json" "$state/operator-recovery"
    sync -f "$state/operator-recovery"; sync -f "$state"
    docker exec "$container" node --input-type=module -e '
      const r = await fetch("http://127.0.0.1:3211/drain", {method:"POST", signal:AbortSignal.timeout(2000)});
      if (r.status !== 200 || (await r.json()).draining !== true) process.exit(1);
    ' >/dev/null
    offline inspect >/dev/null
    systemctl stop "$service"
  fi
  held || fail
  if [[ ! -e "$backup" && ! -L "$backup" ]]; then
    mkdir -m 700 "$backup"
  fi
  [[ -d "$backup" && ! -L "$backup" && "$(stat -c %u:%a "$backup")" == 0:700 ]] || fail
  if [[ ! -e "$backup/backup-ready" ]]; then
    [[ ! -e "$backup/factory.sqlite" ]] || fail
    offline backup >/dev/null
    chmod 600 "$backup/factory.sqlite"
    sha256sum "$backup/factory.sqlite" > "$backup/backup-ready"
    sync -f "$backup"
  fi
  private "$backup/backup-ready" && private "$backup/factory.sqlite" || fail
  sha256sum --check --status "$backup/backup-ready" || fail
  printf '{"fenceHeld":true,"coordinatorOffline":true,"admissionPaused":true,"backupVerified":true}\n'
else
  held || fail
  private "$backup/backup-ready" && private "$backup/factory.sqlite" || fail
  sha256sum --check --status "$backup/backup-ready" || fail
  offline "$action"
fi
