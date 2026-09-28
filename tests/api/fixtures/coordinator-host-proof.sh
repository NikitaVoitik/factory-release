#!/usr/bin/env bash
set -euo pipefail

image='__IMAGE__'
id='__PROOF_ID__'
volume_serial='__VOLUME_SERIAL__'
first="factory-host-proof-${id}-first"
second="factory-host-proof-${id}-second"
proof_dir=''
task_id=''

cleanup() {
  status=$?
  trap - EXIT
  for name in "$first" "$second"; do
    if docker container inspect "$name" >/dev/null 2>&1; then
      docker rm -f "$name" >/dev/null || status=1
    fi
  done
  if [[ -n "$proof_dir" ]]; then
    rm -rf -- "$proof_dir" || status=1
    [[ ! -e "$proof_dir" ]] || status=1
  fi
  if [[ "$status" -eq 0 ]]; then
    printf 'FACTORY_HOST_PROOF={"image":"%s","taskId":"%s","dataMount":"%s","retainedAfterReplacement":true,"cleanedUp":true}\n' "$image" "$task_id" "$data_mount"
  fi
  exit "$status"
}
trap cleanup EXIT

[[ "$(findmnt -n -o TARGET --target /var/lib/factory)" == /var/lib/factory ]]
[[ "$(findmnt -n -o FSTYPE --target /var/lib/factory)" == xfs ]]
data_mount="$(findmnt -n -o SOURCE --target /var/lib/factory)"
[[ "$(lsblk -dn -o SERIAL "$data_mount")" == "$volume_serial" ]]
systemctl is-active --quiet factory-coordinator
[[ "$(docker inspect --format '{{.State.Running}}' factory-coordinator)" == true ]]
[[ "$(docker inspect --format '{{.Config.Image}}' factory-coordinator)" == "$image" ]]
[[ "$(docker inspect --format '{{len .HostConfig.PortBindings}}' factory-coordinator)" == 1 ]]
[[ "$(docker inspect --format '{{(index (index .HostConfig.PortBindings "3210/tcp") 0).HostIp}}' factory-coordinator)" == 127.0.0.1 ]]
[[ "$(docker inspect --format '{{(index (index .HostConfig.PortBindings "3210/tcp") 0).HostPort}}' factory-coordinator)" == 3210 ]]
docker exec factory-coordinator node -e 'fetch("http://127.0.0.1:3210/tasks/absent").then(r => { if (r.status !== 404) process.exit(1) })'

proof_dir="$(mktemp -d "/var/lib/factory/host-proof-${id}-XXXXXXXX")"
chown 1000:1000 "$proof_dir"

start() {
  docker run -d --name "$1" --network none \
    --mount "type=bind,source=${proof_dir},target=/var/lib/factory" \
    -e FACTORY_DEPLOY_PORT=3211 "$image" >/dev/null
  docker exec "$1" node -e '
    const deadline = Date.now() + 30000;
    for (;;) {
      try {
        const response = await fetch("http://127.0.0.1:3210/tasks/absent");
        if (response.status === 404) break;
        throw new Error(`Unexpected coordinator status ${response.status}`);
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }'
}

start "$first"
task_id="$(docker exec "$first" node -e '
  const response = await fetch("http://127.0.0.1:3210/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Isolated EC2 host proof",
      description: "Verify a synthetic task survives container replacement on EBS.",
      complexity: "S"
    })
  });
  if (response.status !== 201) throw new Error(`Unexpected create status ${response.status}`);
  process.stdout.write((await response.json()).task.id);')"
docker exec "$first" node -e '
  const response = await fetch("http://127.0.0.1:3211/drain", { method: "POST" });
  const result = await response.json();
  if (!result.draining || !result.ready || result.activeAttempts !== 0) {
    throw new Error("Coordinator did not drain before replacement");
  }'
docker rm -f "$first" >/dev/null

start "$second"
docker exec -e "PROOF_TASK_ID=$task_id" "$second" node -e '
  const response = await fetch(`http://127.0.0.1:3210/tasks/${process.env.PROOF_TASK_ID}`);
  if (response.status !== 200) throw new Error(`Task was not restored: ${response.status}`);
  const { task } = await response.json();
  if (task.id !== process.env.PROOF_TASK_ID || task.state !== "software_queued") {
    throw new Error("Task changed during container replacement");
  }'
