# Factory-owned coordinator deployment

## Failure inventory and proof ownership

This bounded deployment supports an existing AL2023 x86-64 SSM-managed host, not
provisioning or arbitrary database migrations. Before implementation:

| Failure                                                                      | Required behavior                                                                  | Primary proof                          |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------- |
| Mutable image, malformed instance/region, ambiguous install mode             | Refuse before contacting AWS                                                       | CLI process / fake SSM                 |
| Plan requested                                                               | Validate inputs and describe assets; no AWS or host mutation                       | CLI process                            |
| Send acknowledgement lost                                                    | No send retry; report uncertain submission, never raw provider error               | Fake SSM HTTP boundary                 |
| Invocation pending/not yet visible                                           | Poll the same command only                                                         | Fake SSM HTTP boundary                 |
| Terminal failure, timeout, lost poll                                         | Sanitized command ID/status recovery; never rerun deploy                           | Fake SSM HTTP boundary                 |
| Concurrent host command                                                      | Exclusive nonblocking lock; second command refuses                                 | Host/platform gate                     |
| Wrong OS/architecture, missing preparation, wrong mount/filesystem/EBS       | Refuse before touching application                                                 | Host/platform gate                     |
| Missing or permissive runtime configuration                                  | Refuse; never copy or print secrets                                                | Host/platform gate                     |
| First install over existing DB/service; replacement without selected service | Explicit refusal                                                                   | Host/platform gate                     |
| Image pull/architecture validation fails                                     | Existing process remains selected                                                  | Host/platform gate                     |
| Different migration SQL or DB migration inventory                            | Refuse before drain/stop; no migration override                                    | Docker / SQLite boundary               |
| Candidate automatically dispatches during startup                            | Admission must already be paused, before runner or HTTP admission                  | Real coordinator container             |
| Active durable work or unknown worker state                                  | Drain remains unready; never stop on timeout                                       | Existing drain owner plus host gate    |
| Candidate fails before admission                                             | Restore previous exact image only with identical migration set; no DB restore      | Docker / SQLite boundary and host gate |
| Resume request ambiguous or post-admission failure                           | No automatic rollback; preserve selected candidate for manual recovery             | Host/platform gate                     |
| Reboot/process restart                                                       | Start selected digest paused, validate controls/health, then resume                | Host/platform gate                     |
| Role/auth/TLS configuration                                                  | Reuse root-only host runtime file and mount inventory, never image/receipt secrets | Host/platform gate                     |

The real Docker/SQLite/process proof owns application startup and replacement.
Fake SSM tests own the separate AWS transport protocol, not application behavior.
Host gates require a disposable AL2023 host; local Docker Desktop cannot establish
systemd, EBS identity, or AL2023 reboot behavior. No live deployment is authorized.

## Operator command

Publishing a coordinator image does not deploy it. Obtain the explicitly approved
`repository@sha256:<64 lowercase hex digits>` from the publishing receipt. Use your
normal AWS SDK credential chain (for example, an operator profile), never a token
in command arguments. No SSH, inbound management port, or CI credential is needed.

```sh
pnpm factory deploy coordinator \
  --instance-id "$INSTANCE_ID" --region us-east-2 \
  --image "$APPROVED_IMAGE_DIGEST" --first-install --plan

# Run only after host/configuration, migration compatibility and rollback review.
AWS_PROFILE=product pnpm factory deploy coordinator \
  --instance-id "$INSTANCE_ID" --region us-east-2 \
  --image "$APPROVED_IMAGE_DIGEST" --first-install

# Subsequent factory-owned installation, not adoption of an older Terraform service.
AWS_PROFILE=product pnpm factory deploy coordinator \
  --instance-id "$INSTANCE_ID" --region us-east-2 \
  --image "$APPROVED_IMAGE_DIGEST" --replace
```

`--plan` validates the invocation and describes paths; it creates no SDK client,
makes no provider request, and writes no host/local files. It does **not** certify
that the host, image, credentials, or database are ready. Choose exactly one install
mode. First install refuses any existing application unit, selected pointer,
container, or `factory.sqlite`; replacement requires this factory-managed service
and a matching running selected image. There is no implicit adoption or migration
override. A pre-existing deployment needs a separate reviewed adoption procedure.

The existing AWS SDK sends one `AWS-RunShellScript` command to the pinned instance.
The submitted script and immutable image contain no host runtime secrets. The host
uses an ephemeral mode-700 Docker ECR auth directory under `/run`, obtains an ECR
password with its standard AWS CLI credential chain, and removes that directory.
No persistent Docker login is created. Host IAM needs appropriate ECR read access;
the operator needs SSM send/invocation observation access. No IAM is provisioned
or widened by this command.

## Host configuration and ownership

Infrastructure owns XFS tooling and safe data-volume preparation, not Docker or
AWS CLI installation. Its `/etc/factory/host.env` identifies `FACTORY_VOLUME_SERIAL` as the
EBS serial (for example, `vol0123456789abcdef0`, without the hyphen).
Both the provisioning file's `FACTORY_VOLUME_SERIAL='vol0123456789abcdef0'`
and an unquoted serial are accepted by a non-executing parser; the file is never
sourced.
`factory-host-prepare.service` must already be active. Factory checks AL2023,
x86-64, the exact `/var/lib/factory` mount target, XFS, and the backing disk serial
on deployment **and service start**. Factory never formats a disk.

Only explicit factory `--first-install`, under the deployment lock and after host,
runtime-file, mount and existing-installation checks, installs missing host
commands using AL2023 `dnf install -y docker awscli-2` (only the missing packages).
It enables and starts `docker.service`, then verifies both commands, AWS CLI v2
and the Docker daemon before image pull or application installation. It does not
upgrade existing packages or restart an already-running Docker daemon. A visible
existing container is refused before bootstrap and checked again after Docker
starts. Host package versions come from the approved AL2023 repositories; these
are separate from pinned container Codex/GitHub CLIs.

Service startup (including verification/restart) and `--replace` only verify these
dependencies; they never install packages, enable/start Docker or repair the host.
Missing commands fail with `docker-missing` or `aws-cli-missing`; a non-v2 AWS CLI
fails with `aws-cli-version`, and daemon verification with `docker-unavailable`.
First-install failures use `dependency-installer-missing`, `dependency-install`,
`docker-enable` or `docker-start` as applicable. Errors are fixed sanitized codes,
never package/provider output. These refusals precede image pull, drain, selection
or application service changes. Dependency setup never obtains or imports auth
files; ECR login remains the later ephemeral standard-credential-chain operation
described above, with no new SSM/IAM privileges. `--plan` remains side-effect-free.

The operator must separately provision these files on the host:

| Asset                      | Contract                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/etc/factory/host.env`    | Root-owned regular nonsymlink file, mode 600; provisioning-owned volume identity                                                                              |
| `/etc/factory/runtime.env` | Root-owned regular nonsymlink file, mode 600; Docker env-file syntax; never sourced, uploaded or printed                                                      |
| `/etc/factory/mounts.conf` | Root-owned regular nonsymlink file, mode 600; one `absolute-source absolute-target ro\|rw` per line; blank lines and `#` comments allowed; no spaces in paths |
| `/var/lib/factory`         | Intended already-mounted persistent data disk, runtime UID/GID 1000; exact authoritative SQLite path `/var/lib/factory/factory.sqlite`                        |

An empty `mounts.conf` is valid. Nonsecret syntax example:

```text
/etc/factory/roles /app/agents ro
/etc/factory/codex /home/node/.codex rw
/etc/factory/github /home/node/.config/gh rw
```

Actual Codex/GitHub authentication is operator-managed and must remain accessible
to UID 1000 without becoming public. Roles under `/app/agents` must be read-only.
Supported mount destinations are `/app/agents`, `/home/node/.codex`,
`/home/node/.config/gh`, `/workspaces`, `/etc/factory/tls`, and descendants.
Other destinations, path traversal, and mounts over application code or the DB
are refused. Existing supported mounts and env-file contents are reused unchanged
for candidate, previous image, and reboot; the deploy command never transmits them.
Custom configuration outside these destinations needs operator review rather
than silently broadening the mount contract.

Factory installs exactly one application supervisor path:
`/usr/local/lib/factory/deploy-host.sh` and
`/etc/systemd/system/factory-coordinator.service`. The service requires and starts
after `docker.service` and `factory-host-prepare.service`; Terraform must not
create, rewrite or start it. Root-only selection metadata is
`/etc/factory/deployment/{selected,stage}` on the host root disk, **outside** the
runtime-writable data mount. This survives host reboot, not host replacement.
Host replacement with a retained DB is an explicit unsupported adoption gate.

The service uses Docker's ordinary bridge, publishes **only**
`127.0.0.1:3210:3210`, and keeps deployment control at container-local
`127.0.0.1:3211` through `docker exec`. It overrides only the fixed DB path,
management binding/ports, and startup admission pause. It does not add host
networking, change IMDS provisioning, publish worker ports, or open security groups.
Configured worker HTTPS (`FACTORY_WORKER_HTTPS_PORT` or TLS certificate/key setting)
is refused in this slice, even if set to an empty value; do not remove required
production settings merely to bypass this gate. Private worker HTTPS, public
HTTPS, QA worker deployment and Cloud identity verification remain separately
reviewed rollout gates. This command does not certify a complete local worker
environment either.

## Switch, health and limited rollback

The host takes a nonblocking exclusive deployment lock before preflight or image
pull. A second deployment refuses instead of waiting and applying an unexpected
image later. Healthy service startup takes that same lock, revalidates the stage
and selected image under it, and holds it through health, resume intent,
acknowledgement and the final healthy state. It releases the lock before the
long-running container wait. A deployment cannot race startup admission.
Verification-stage startup does not take the lock (the deployer is holding it
while awaiting candidate health), but requires an existing lock owner and
revalidated verification state; an orphaned verification-stage restart refuses.
On replacement it pulls and checks the candidate before disturbing
the current coordinator. Both images must produce the exact same migration
fingerprint (ordered registered versions/filenames **and SQL bytes**), and a
network-none image-user helper reads the mounted database read-only, requiring the
exact migration inventory and SQLite `quick_check=ok`. No app startup or migration
is used for this compatibility inspection.

Different migration sets refuse before drain or stop on ordinary `--replace`.
There is no general override or down-migration facility. A fresh first install
can create a fresh schema. The sole explicit exception is the reviewed QA
idle-stop transition described below; all other schema changes require a
separately approved migration/backup/restore procedure.

Factory sends `POST /drain`, waits up to 300 seconds for the existing structured
`ready` contract, and never stops a coordinator whose work has not drained.
A drain timeout leaves the running process **paused**; an operator must decide
when it is safe to cancel the drain. A candidate always starts with
`FACTORY_START_DRAINED=1` before automatic runner or HTTP dispatch admission.
The deployer checks the structured drain control and the existing management
task lookup's expected 404, waits up to 30 seconds, checks the DB again, then
explicitly resumes.

Only a failure **before the first resume attempt**, with a previous selected
image and compatible read-only DB check, attempts automatic image restoration.
The previous image starts paused and must pass the same health gates before it
is resumed. A successful restoration still makes the deployment command fail,
so it cannot be mistaken for a successful candidate rollout. No DB bytes are
restored; identical SQL does not prove arbitrary application data rewrites are
reversible. After the first resume attempt, work may have started and there is
**no automatic image rollback**, including a lost HTTP acknowledgement.

The persistent stage changes before consequential actions:

- `verify`: the selected image may start only paused while its deploy lock owner
  exists; an already-running interrupted candidate stays paused, and an orphaned
  restart refuses.
- `resume-uncertain`: admission may have happened; reboot/restart fails closed.
- `healthy`: a verified selected image can restart paused, check DB/control/health,
  then resume; it never selects an image from Terraform or a mutable tag.

All resume paths, including supervisor startup and restoration, use one owner:
write and flush `resume-uncertain`, attempt resume, then write and flush `healthy`
only after acknowledgement. Selection and stage writes flush the temporary file's
filesystem with GNU `sync -f`, atomically rename, and flush the state directory's
filesystem before the next consequential action. A failed flush prevents that
action. This is an explicit software durability barrier, not a completed hardware
power-loss proof.

Failed stopped containers retain host-local logs until the next restart replaces
that stopped owner; private Docker logs are never copied into command receipts.
Systemd bounds automatic restart attempts; it never substitutes an older image
after production admission.

### Reviewed QA idle-stop migration: v29 to v30 only

This opt-in is **not a general migration override**:

```sh
AWS_PROFILE=product pnpm factory deploy coordinator \
  --instance-id "$INSTANCE_ID" --region "$REGION" --image "$IMAGE_DIGEST" \
  --replace --qa-idle-stop-migration --plan
```

Review the plan before separately authorizing the same command without `--plan`.
This procedure supports exactly old registered migrations 1–29 and a candidate
that adds only version 30, `030_qa_idle_stop.sql`. The only approved schema
change relaxes `reusable_workers`' CHECK so a clean idle slot can persist
`stopping` without an invocation: attempt, QA lease, boot and bootstrap fields
remain NULL, and `last_boot_id` and `cleared_version` remain present. Columns,
stored rows and configuration snapshots are preserved. Ordinary `--replace`
continues to require its unchanged full-fingerprint equality guard.

Before drain, the candidate helper validates its exact migration inventory and
the reviewed v30 SQL SHA256
`a10c9808515d4e4192f6807dfa7638fb2acefdb1ea347bb2f06d5e218e579c57`,
then compares its 1–29 fingerprint against the old image's full fingerprint:
registered versions, filenames **and SQL bytes** must match. The live DB must
have the exact old history; legacy receipts are not automatically reconciled
by this deployment. The existing exclusive lock, preflight and TLS checks
still apply. After successful structured drain, a separate read-only check
requires no running attempts/local conversations, no creating/running cloud
conversations or submitting/accepted cloud turns, no reserved/running QA leases,
and only clean stopped/idle worker slots with no held QA lease. Historical
blocked QA receipts without slot ownership remain intact. Active, quarantined
or uncertain slots refuse **before stop**, leaving the old coordinator running
but drained.

The deployer snapshots private selection/configuration and persists
`migration-held` **before stopping** the coordinator. This stage refuses all
supervisor startup. It proves both service and container are stopped before
backing up. The backup uses SQLite's backup API, which includes committed WAL
contents; it is not a copy of the main DB that might omit its WAL. The backup is
converted to standalone DELETE-journal format and validated with exact history,
full `integrity_check` and `foreign_key_check`.

Backups remain host-private under
`/etc/factory/deployment/qa-idle-stop-backup-XXXXXXXX/` (root-owned directory
mode 700, files mode 600). `qa-idle-stop-backup` records the chosen directory;
`qa-idle-stop-backup-ready` records a successfully validated and flushed backup.
The directory contains `factory.sqlite`, old `selected`/`stage`, the installed
helper, systemd unit, `runtime.env` and `mounts.conf`. These snapshots contain
private data: **never attach, print or upload them to shared receipts**. Retain
them until the owner separately authorizes host-private retention/cleanup.
The deployment does not change runtime config, mount configuration or the unit.

Only after this backup does a root, network-none container with no runtime env,
credentials or worker mounts call the candidate's `openFactoryDatabase`.
There is no coordinator startup, worker action or model turn in this container.
The helper validates the exact v30 history, integrity and foreign keys, and
compares all stored values against the backup (including old history timestamps
and configuration snapshots), excluding only the appended v30 receipt.
Any unrelated startup retirement rewrite also fails this preservation gate.
The candidate then starts paused and passes the existing health/database gates.

**Restore boundary: before the first resume attempt only.** A detected failure
before that boundary stops the candidate, proves it stopped, verifies unchanged
runtime config/unit against the snapshots, restores the standalone backup with
candidate WAL/SHM/journal sidecars removed, validates restored rows/history, and
restores the old helper and immutable selection. It starts the old image paused,
checks health, and attempts resume exactly once. Successful restoration still
fails the deployment command with
`qa-migration-restored-previous-pre-resume`; it is not a successful rollout.
After any candidate or restoration resume attempt, lost acknowledgement may
mean work started: **never automatically restore DB bytes or change images**.

Fixed diagnostic codes deliberately omit env, DB values and private response
bodies. `qa-migration-active-or-invalid-held-running` leaves the old process
drained; `qa-migration-backup-unverified-held`,
`qa-migration-restore-precondition-held` and
`qa-migration-restore-unverified-held` require manual inspection while admission
remains closed. `qa-migration-stop-uncertain`, `qa-migration-hold-uncertain`,
`qa-migration-helper-uncertain`,
`qa-migration-resume-uncertain` and
`qa-migration-rollback-resume-uncertain` mean the named boundary was not proven.
An interrupted/killed command does not automatically restore anything. Observe
the same SSM command, establish no remaining lock owner or running migration
container, and obtain owner approval for private manual recovery. Do not edit
`stage` to force startup, replay the opt-in on v30, or restore a backup after
possible admission. This slice was implemented with static checks only by
explicit owner request; it does not claim live rollout or failure-injection proof.

## Uncertain commands and recovery

CLI output is sanitized JSON lines: pinned instance/region/image/mode, returned
command ID and known SSM status only. Raw SSM stdout/stderr, runtime env, mount
contents, application responses and provider exception messages are not emitted.
Keep these receipts locally. The CLI never automatically retries submission.
`--wait-seconds` (1..1800, default 1200) controls observation, **not** cancellation;
SSM execution timeout is 900 seconds.

```sh
AWS_PROFILE=product pnpm factory deploy status \
  --instance-id "$INSTANCE_ID" --region us-east-2 --command-id "$COMMAND_ID"
```

If submission is uncertain and no ID was acknowledged, inspect SSM history for
the pinned host and deployment time before considering any new command. If
observation fails or expires, use `deploy status` to observe that **same** command,
not a new deployment. `Success` means the host command completed its gate;
`Failed`, timeout or cancellation does not imply the old image is still selected.

Use a separately authorized SSM session/Run Command for host recovery. Inspect
only nonsecret `selected`/`stage`, service/container state and structured local
control. Do not dump runtime config or application logs into a shared receipt.
Verify the original command has terminated and no deploy lock owner remains
before any manual action. `verify` may refer to either old or candidate image;
`resume-uncertain` means admission cannot be assumed paused. Drain/reconcile
durable work before selecting another image. Do not edit `stage` to `healthy`
merely to make a subsequent command pass. An interrupted first install can leave
a created DB and installed service, and must be recovered explicitly rather than
rerunning `--first-install`. There is intentionally no automatic recovery command
that guesses a safe image or reverses a database.

## Local proof and remaining deployment gates

```sh
pnpm exec playwright test tests/api/coordinator-deploy-transport.spec.ts \
  --project=api --workers=1 --retries=0
FACTORY_DEPLOY_SMOKE=1 FACTORY_CONTAINER_SMOKE=1 \
  pnpm exec playwright test tests/api/coordinator-deploy.spec.ts \
  tests/api/coordinator-container.spec.ts --project=api --workers=1 --retries=0
```

The opt-in host-command proof executes the **actual** factory deployment script
against real amd64 coordinator processes, SQLite, and digest pulls from a disposable
Docker-VM-loopback registry. Only unavailable OS/EBS inspection and systemd are
faked; a Docker CLI shim maps the isolated data-volume path, container name and
host loopback port. It does not fake image pull, health, drain, SQLite, migration
checks, selection state or restoration. It retains a sanitized
`factory-deploy-receipt` and cleans its unique containers, named data/registry
volumes and test images. The separate container owner proves startup-paused
automatic/manual admission and explicit resume. Fake SSM runs the real CLI/SDK
against a synthetic HTTP endpoint and retains per-outcome receipts.
The host harness also delivers a real restart resume while losing its
acknowledgement, proves the uncertain stage blocks another startup, forces the
startup/deployment interleaving with a FIFO health barrier, and injects a failed
state flush to prove admission remains paused. Restoration admission is checked
before any later restart can mask a missing acknowledgement. Its quoted host
identity fixture matches the provisioning contract.

These are **not** real AL2023, EBS identity, ECR authentication/IAM, systemd restart
or reboot proofs. Before production use, approve a disposable AL2023 SSM-only
host gate for concurrent deployments, bad mount/platform/config refusal,
drain timeout with active durable work, interruption at each persistent stage,
resume acknowledgement loss, actual reboot, ECR permission failure and cleanup.
No live AWS rollout, production service installation, external image publication,
or Terraform apply is part of the local validation.

## AWS provisioning and QA prerequisites

Infrastructure is owned by `example-org/infrastructure`, under `AWS/`. Its Terraform
provisions resources and prepares the host; it does not select an application
image or deploy the service. Review and authorize infrastructure changes separately.
Changing user data can stop or replace a host depending on the provider; never use
an apply as an application rollout. Back up and drain a retained coordinator first.

### Coordinator and publishing

- `factory-coordinator-host.tf` supplies the SSM-managed AL2023 host and independent
  encrypted SQLite volume. Confirm host preparation succeeded and the exact volume
  is mounted before deploying. EC2, public IPv4, EBS, ECR and related services incur
  charges; stopping compute does not eliminate storage costs.
- Retrieve `factory_coordinator_instance_id` and `factory_coordinator_data_volume_id`
  outputs. Choose the image from the publishing workflow's immutable digest receipt,
  not Terraform. Keep the management API host-loopback-only; use an authorized SSM
  tunnel for operator access, not public ingress.
- `factory-coordinator-image.tf` owns ECR and the GitHub OIDC publishing role. Set
  the factory repository variable `AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN` from its
  role output after approval. It permits publication, not EC2 deployment. Preserve
  the immutable GitHub organization/repository subject and `main` restriction;
  every workflow on that ref shares the trust boundary. Review existing account-wide
  OIDC-provider ownership rather than create or destroy a shared provider blindly.
- Retain digests still used by deployments. ECR scan-on-push is informational,
  not proof of safety. Retiring the host/data volume requires explicit backup and
  destruction review; the volume's destruction guard must not be bypassed casually.

### QA slot: not yet deployed

`factory-worker-slot.tf` is a resource-only proposal. Its required inputs cover the
reviewed AMI/account/CMK, existing VPC-associated private DNS zone and hostname,
new evidence bucket, and explicit retention choice. Inspect their descriptions
and validation in Terraform; no worker image, service or credentials are installed.

- Initial apply creates a **running, billable** instance. Approve a stop deadline
  and independently verify it stopped before allowing work. Terraform must not
  manage steady-state power: doing so could interrupt a live lease on a later apply.
- The fixed QA identity is `slot-1`, with mailbox
  `/product/factory/workers/slot-1/bootstrap`. Approve the SecureString tier and CMK
  policy before minimizing permissions. Clearing the current mailbox does not
  erase historical bearer-token versions. The coordinator's other-parameter read
  denies can affect SSM features; the worker has neither managed-node SSM rights
  nor ECR pull rights. Approve maintenance and credential delivery explicitly.
- Private worker HTTPS requires DNS, a matching certificate SAN, trusted CA and
  renewal ownership. Deliver certificate/key out of band, never through Terraform,
  state, images or shared logs. Keep worker traffic restricted to its dedicated SG,
  management on loopback, and deployment control unpublished. The current deploy
  command refuses worker HTTPS; enabling it is a separate rollout, not a flag to
  bypass. See [runtime configuration](README.md#cloud-software-and-ec2-qa-readiness).
- Hosts require IMDSv2 with hop limit 1. Do not assume bridge containers can obtain
  instance credentials; verify the actual chain without silently raising the limit,
  selecting host networking or embedding static keys. Public IPv4 and unrestricted
  outbound TCP 443 are not private-subnet isolation.
- Evidence is private and unversioned. Enabling versioning requires `GetObjectVersion`
  rights and noncurrent-version retention review. Public Notion report downloads
  need separately approved object-scoped access and publishable report text, not
  a public bucket; see [evidence delivery](../NOTION_QA_EVIDENCE.md).
- Approve the worker runtime/browser/repository access, TLS, lease recovery and
  cleanup, then prove upload/readback, authenticated result and clean-stop callbacks,
  and independent stopped-state observation. Offline tests do not establish these
  live prerequisites or Codex environment access.

The separate conversation profile in `factory-conversation-worker.tf` grants access
to the shared `sessions/` prefix, not per-conversation isolation. Do not attach it
to the QA slot.
