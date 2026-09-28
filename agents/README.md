# Agent launch configurations

Each named agent uses `<name>.json` from this directory. The factory reads and validates the
file when a new invocation starts; changes do not affect a run already in progress. Set
`FACTORY_AGENT_CONFIG_ROOT` to use a different authoritative directory. Changing an isolated
worktree's config does not change the authoritative copy until those edits are brought over.

- `instructions`: the assistant's shared role guidance, prepended to its **user prompt**, not a
  Codex system/developer instruction. Task details and result handling belong to the invocation.
- `codex.executable`: Codex CLI executable.
- `codex.model`, `codex.reasoningEffort`: set to `null` to use Codex defaults.
- `codex.mcps.enabled`, `codex.mcps.disabled`: names of servers already configured in the
  local Codex installation. These produce explicit per-name `--config` overrides; they do not
  define/authenticate servers or disable unnamed ambient servers.
- `codex.plugins.enabled`, `codex.plugins.disabled`: installed plugin keys such as
  `example@marketplace`. These produce explicit per-name overrides; enabling a plugin also
  enables Codex's plugin feature. Unnamed ambient plugins remain governed by ambient Codex config.
  Codex 0.157 splits `--config` paths at dots, so plugin keys containing dots cannot be selected
  through this adapter.
- `workspace`: `scratch` prepares a new empty private run directory for a conversational
  specialist; `product-software` prepares private clean-main product checkouts for local messages
  and task/PR branches for structured software work; `product-qa` is the structured QA workspace.
- `invocations`: a nonempty set of supported code-owned input/completion pairs. `structured-qa`
  takes `qa-task-snapshot` and completes through `qa-evidence-report` (only on `product-qa`);
  `structured-software` takes `software-task-snapshot` and completes through `github-pr`
  (only on `product-software`); `conversation` takes `message` and completes through `reply`
  (on `scratch` or `product-software`). Invalid combinations fail config validation before launch.
  QA has no conversational completion until report-link delivery exists.

Invoke a named conversational assistant locally with:

```sh
pnpm factory agent run analyst --message-file /path/to/request.md
```

This reads the current config and returns a reply plus the path of a private `reply.txt` artifact.
Runs have unique `0700` directories under `.factory-runs/` (or `FACTORY_AGENT_RUN_ROOT`), and
remove the run directory on failure. A `product-software` message checks out fresh product main
branches; it does **not** publish PRs. No persistence or follow-up session is implied.

For a resumable **local** conversation, export `FACTORY_AGENT_SESSION_BUCKET=example-factory-sessions`,
`FACTORY_AGENT_SESSION_REGION=us-east-2`, `FACTORY_DATABASE_PATH=<private SQLite path>`,
and AWS credentials through the standard chain (for example `AWS_PROFILE=product` after `aws login`).
The CLI does not automatically load `.env`. Then use:

```sh
pnpm factory agent conversation start analyst --message-file /path/to/request.md
pnpm factory agent conversation continue <conversation-id> --message-file /path/to/reply.md
pnpm factory agent conversation remote-continue <conversation-id> --message-file /path/to/reply.md
```

The new path starts a non-ephemeral Codex thread, uploads **only its validated rollout file** under
`sessions/` in S3, and records the S3 key, digest, version, and named config snapshot in local
SQLite. Each continuation restores that file into a fresh private Codex home and resumes by
explicit thread ID; the local workspace remains writable and available on this machine. A failed
restore or turn blocks the conversation rather than silently starting again. Git operations
belong to the conversational agent; no Git commit SHA is stored by the factory and `/land` is
not implemented. `remote-continue` runs a separate worker process over an authenticated HTTP
work-order and completion protocol. Only the coordinator opens SQLite; each claim has a scoped
bearer token whose digest, never the raw token, is persisted until completion or blocking. The
CLI serves this protocol on a temporary loopback port and passes the token to its child over
stdin. The worker restores and uploads through S3 using its own AWS credential chain. This is
**not EC2 orchestration**: the coordinator does not launch other machines, messages for claimed
turns live in its memory, and interrupted uncommitted claims still require operator recovery.
Before acknowledging completion, the coordinator independently downloads the worker's proposed
S3 object and verifies
its length, SHA-256, and Codex thread metadata. If the worker loses the success response, the
committed checkpoint and coordinator-held reply still determine the local CLI result. If the
coordinator process crashes after committing, the checkpoint version remains authoritative but
the in-memory reply may be lost; inspect `status` rather than replaying that turn. When deploying
across hosts, use an authenticated protected transport (HTTPS), an instance role for S3, and a
GitHub workspace recovery plan; a fresh machine cannot read the previous machine's unpushed edits.

To verify actual Codex resume behavior (not just a fake executable), run the opt-in live E2E with
a logged-in Codex CLI:

```sh
FACTORY_LIVE_CODEX_CONTINUITY=1 pnpm exec playwright test \
  tests/api/conversation-continuity.spec.ts --project=api --grep '@live'
```

It makes two live model calls with a synthetic marker, restores the first session into a second
private `CODEX_HOME` through the local S3-compatible HTTP fixture, and verifies the second reply
recalls that marker and uploads a new session generation. The test cleans up its local data and
attaches a receipt without response bodies. It is **not** a CI merge gate or a live AWS-bucket test;
the regular deterministic E2E still exercises the S3 request path with a fake executable.

For the separately opt-in, billable **one-turn AWS smoke**, first authenticate `AWS_PROFILE=product`
and ensure the `factory-conversation-worker` EC2 instance profile is provisioned. Then run:

```sh
AWS_PROFILE=product pnpm test:e2e:aws:conversation
```

The smoke creates a temporary instance and security group restricted to the operator's current
IP for SSH, verifies its host key against AWS console output, and connects its worker to the
local loopback coordinator through an encrypted reverse SSH tunnel. The worker uses its EC2 role
to restore and upload only synthetic session data in the real `example-factory-sessions` bucket; it uses a
fake Codex executable, **not** remote model credentials or a copied `auth.json`. The test must
terminate the instance and delete its disk, temporary SSH key/security group, and versioned
synthetic S3 objects. If the operator or machine disappears before cleanup completes, locate
the tagged experiment resources in AWS and remove them explicitly. This is a portability and
network proof, not a persistent coordinator, real-model deployment, GitHub recovery, or `/land`.

On failure, the test attaches a recovery receipt with a nonsecret `SmokeId`, region, instance ID,
conversation ID, and cleanup outcomes. `ExpiresAt` is a **manual recovery hint**, not a sweeper.
To inspect only that run before any manual deletion (use the ID from the receipt):

```sh
aws ec2 describe-instances --profile product --region us-east-2 \
  --filters "Name=tag:SmokeId,Values=$SMOKE_ID"
aws ec2 describe-volumes --profile product --region us-east-2 \
  --filters "Name=tag:SmokeId,Values=$SMOKE_ID"
aws ec2 describe-security-groups --profile product --region us-east-2 \
  --filters "Name=tag:SmokeId,Values=$SMOKE_ID"
aws ec2 describe-key-pairs --profile product --region us-east-2 \
  --filters "Name=tag:SmokeId,Values=$SMOKE_ID"
```

Terminate any still-running tagged instance, confirm its root volume and network interface are
gone, then remove only the matching security group and EC2 key pair. If the receipt reports
remaining synthetic S3 versions, list them first:

```sh
aws s3api list-object-versions --profile product --bucket example-factory-sessions \
  --prefix "sessions/$CONVERSATION_ID/"
```

Delete only those exact versions and delete markers—not the bucket or other conversations.

The CLI prints the checkpoint version after a successful turn. If its process dies while a turn
is claimed, the conversation remains `running`; it must not be retried automatically. **After
confirming that the former worker is no longer active and inspecting possible GitHub side
effects**, an operator may deliberately return to the last committed S3 checkpoint. Read the
version and claim ID together; a stale claim ID cannot revoke a replacement worker's claim:

```sh
pnpm factory agent conversation status <conversation-id>
pnpm factory agent conversation recover <conversation-id> \
  --expected-version <version-from-status> --expected-claim-id <claim-from-status> \
  --acknowledge-interruption
```

Recovery does not declare the interrupted turn successful or replay it. Immutable S3 object
keys include a new attempt ID, so an upload completed just before a crash cannot prevent a
later, explicitly authorized attempt. Such unreferenced objects need a separate retention/cleanup
policy; the local CLI does not delete arbitrary session history.

The one-shot `agent run` child uses `exec --ephemeral --sandbox workspace-write`. Conversation
turns do not use `--ephemeral`; they get a fresh private Codex home for each turn with local
references to operator-provided authentication/config, neither of which is uploaded to S3. Both
use a minimal process environment. An operator may explicitly pass additional environment
variable **names** through `FACTORY_AGENT_ALLOW_ENV=NAME_1,NAME_2`; Notion variables are
disallowed. Never put values or credentials in agent configs. The Codex sandbox and environment
policy do **not** prevent reads of arbitrary host files; deploy a stronger OS/container boundary
when host-secret read isolation is required. Keep `.factory-runs/` private and out of version
control.

Adding a file is enough for another named assistant **when** it uses these supported workspace,
invocation, and completion adapters; it does not register a new event source. Slack/Jev routing,
EC2-per-turn orchestration, custom triggers, and Slack QA report links are not implemented.

## Coordinator deployment drain

Set `FACTORY_DEPLOY_PORT` to enable a separate deployment-control HTTP listener, always bound
to `127.0.0.1`. Do not forward or publish that port to worker hosts. The deployment process
must run on the coordinator host (or enter its container network namespace).

```sh
curl -fsS -X POST http://127.0.0.1:$FACTORY_DEPLOY_PORT/drain
curl -fsS http://127.0.0.1:$FACTORY_DEPLOY_PORT/drain
```

The first request stops new dispatches, including manual `POST /dispatch`, but preserves
queued tasks, Notion intake, status updates, and worker result callbacks. Poll until `ready`
is `true`: no launch is in progress, no attempt or conversation claim is running, and both
local worker processes have exited. If the deploy deadline expires, **keep the running
coordinator and workers** and cancel the drain:

```sh
curl -fsS -X DELETE http://127.0.0.1:$FACTORY_DEPLOY_PORT/drain
```

This is a coordinator admission and local-process guard, **not** an AWS deployment pipeline
or remote EC2 worker lifecycle tracker. Before remote workers are introduced, the launcher
must report their actual termination as well as their result; a recorded callback alone is
not proof that the worker exited. Direct CLI access to the coordinator's SQLite file bypasses
this guard and is not a supported deployment path. The deployed coordinator does not yet
start conversation turns; when it gains that ability, its admission and in-memory reply
lifecycle must join this drain before enabling conversation deployments.

## Coordinator container proof

`Dockerfile` packages the coordinator for Linux x86-64 with the compiled `better-sqlite3`
addon and SQLite migrations. It runs as a non-root user. **Mount persistent storage** at
`/var/lib/factory` (writable by UID 1000); replacing the container without the same mount
loses its database. The image contains no `.env`, credentials, browser state, or Codex login.
The GitHub Actions workflow builds and tests the image on PRs and manual runs. On a push to
`example-org/factory`'s `main`, after those checks pass, it uses a temporary AWS OIDC session to
publish that same image to the private `factory-coordinator` ECR repository. Publishing does
not deploy it.
The image defaults to loopback-only API binding. If the container must accept connections
from outside its network namespace, set `FACTORY_HOST=0.0.0.0` explicitly and restrict the
published port to a trusted loopback/private boundary; this API has unauthenticated
management routes.

With Docker running, exercise a real container replacement and inspect the attached synthetic
receipt:

```sh
FACTORY_CONTAINER_SMOKE=1 pnpm exec playwright test \
  tests/api/coordinator-container.spec.ts --project=api --workers=1
```

This opt-in test builds a disposable image, creates an isolated named volume, starts a
coordinator, stores a synthetic task, drains and removes that container, then starts a new
container with the same volume and verifies the task survived. It removes the volume, image,
and containers afterward. The test explicitly binds the API to the container interface but
publishes it to the host's loopback **only**. The deployment-control port stays on the
**container's** loopback and is accessed through `docker exec`, not `docker -p`.

Image publishing requires the `AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN` GitHub repository variable
from the infrastructure Terraform output; no AWS access key is stored in GitHub. ECR tags
include the commit, workflow run ID, and attempt to work with immutable tags on reruns.
The Actions job summary records the exact ECR `repository@sha256:...` digest for later
deployment. This workflow does not package or update remote workers.

## Coordinator EC2 host proof

The infrastructure repository's `AWS/factory-coordinator-host.tf` defines one SSM-managed
host, with no inbound traffic and an encrypted EBS volume for SQLite. After its separate
Terraform plan and apply are approved, copy the `factory_coordinator_instance_id`,
`factory_coordinator_data_volume_id`, and `factory_coordinator_image` Terraform outputs
into these variables in your local shell
(do not write AWS credentials or these values into `.env`):

```sh
AWS_PROFILE=product FACTORY_COORDINATOR_HOST_SMOKE=1 \
  FACTORY_COORDINATOR_INSTANCE_ID="$INSTANCE_ID" \
  FACTORY_COORDINATOR_VOLUME_ID="$VOLUME_ID" \
  FACTORY_COORDINATOR_IMAGE="$IMAGE" \
  pnpm exec playwright test tests/api/coordinator-host.spec.ts \
    --project=api --workers=1 --retries=0
```

This opt-in E2E test uses SSM Run Command to verify the `t3.small` has no inbound
security-group rules, requires IMDSv2, is running the specified exact image, and has
mounted the intended encrypted XFS EBS disk. It creates a unique synthetic SQLite database on that disk,
drains and replaces only its own disposable containers, verifies the task survives,
then removes both containers and its test database. A Playwright receipt records the
image, task, SSM command, and cleanup result. On failure the recovery attachment
identifies the isolated proof resources for inspection. It does not stop or modify
the running coordinator, start real Notion work, or deploy workers.
