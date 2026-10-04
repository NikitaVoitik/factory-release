# Agent launch configurations

Shared guidance, QA/software playbooks and Markdown skills are editable separately
from these runtime configurations. See [editable agent guidance](GUIDANCE.md) for
S3 publication, current-content refresh on start/resume, and first-time setup.

## Cloud software and EC2 QA readiness

The task dispatcher has three explicit execution modes:

- `FACTORY_EXECUTION_MODE=local` is the safe default. It preserves the local
  software and QA process launchers; it does not start an EC2 worker.
- `FACTORY_EXECUTION_MODE=codex-cloud` selects Cloud software with the existing
  local QA launcher. It does not require AWS, worker HTTPS or S3 configuration.
  Configure the normal local QA workspace/agent settings; without them QA stays
  queued and admission pauses when QA reaches the queue head.
  The local QA delegate atomically filters claims/reservations to QA, so a
  changed queue head cannot route software through a local fallback.
- `FACTORY_EXECUTION_MODE=codex-cloud-ec2` selects Codex Cloud for software and
  one pinned EC2 slot for QA. It requires the configuration below and does not
  automatically fall back to local software or the retained old software EC2
  setup when a Cloud submission fails.

This selection applies to structured task dispatch. The named conversational
commands documented below remain local; they are not Cloud conversation APIs.

Cloud software loads and validates the authoritative `software.json` from
`FACTORY_AGENT_CONFIG_ROOT` (or this repository's `agents/` directory by default)
for each new submission, requiring its `structured-software` invocation.
Current shared/software guidance is prepended to the stdin user prompt alongside the pinned
task, approved repositories, exact PR head branch, and untrusted QA/S3 evidence
context. Invalid config or guidance rejects before reserving a Cloud attempt or invoking
the CLI. New submissions and conversation follow-ups load current guidance; reconciliation
does not resubmit an already accepted task or reload its prompt.

This is **instruction parity**, not local runtime parity: `codex.executable`,
reasoning effort, MCP and plugin overrides, and local workspace setup
from the role config are not applied to Cloud. The native backend forwards
`codex.model` via `--model` when nonnull; null preserves the installed tool's
default (observed GPT6.1Sol), not a factory-selected replacement. The legacy
backend retains its existing model behavior. The coordinator's
Cloud CLI executable is selected by the Cloud adapter; the selected Cloud
environment owns its runtime, tools, authentication, and repository access.
`workspace` and `invocations` still validate the software role contract, but do
not provision local checkouts in Cloud. QA and named conversational agents do
not route through this adapter.

Configure a published, accessible `FACTORY_CODEX_CLOUD_ENVIRONMENT_ID` and an
explicit `FACTORY_CODEX_CLOUD_BASE_BRANCH`. The legacy backend uses the Codex
CLI's supported login flow; the native backend uses that CLI's file-backed
ChatGPT OAuth cache, as described below. Authenticate GitHub through `gh`; do not copy credential
files to a VM or commit credentials. A login status alone does not establish
that the selected Cloud environment is accessible. Cloud submission is an external
side effect: uncertain receipts are fenced rather than automatically resubmitted.
Completion uses PR publication as the output hook: independently verified open
PRs on the immutable approved task branches, with
changed descendant heads when a baseline exists. A strong model's normal report
is welcome; no structured final reply, SSH, callback VM or webhook is required,
and narrative/task status alone never moves a task to Prepped. Missing PRs after
completion retain the existing bounded observation cadence/deadline/quarantine.

### Factory-owned native Cloud bridge

Select `FACTORY_CODEX_CLOUD_BACKEND=codex-new-cloud` explicitly; the default
`legacy` continues to use `codex cloud exec/list`. The native default is the
factory-owned `src/dispatcher/codex-native-cli.ts`, invoked with Node. Leave
`FACTORY_CODEX_NEW_CLOUD_EXECUTABLE` unset or empty; an explicit executable
override must implement the actor-bearing native receipt protocol. The old
Helium-backed executable is no longer compatible. Legacy
`FACTORY_CODEX_EXECUTABLE` remains separate.

Authenticate with `codex login`. The bridge reads `$CODEX_HOME/auth.json`
(default `~/.codex/auth.json`) in memory. Only file-backed ChatGPT OAuth is
supported, not API keys or browser cookies. Codex owns credential renewal:
missing/expired credentials fail before network access with an operator error,
never trigger a browser fallback or a homemade refresh-token flow.
HTTP calls go directly to `https://codex-cloud-backend.chatgpt.com/v1/`;
WebSocket calls use the same native backend, not the browser frontend proxy.

Preflight and submission use the same non-secret SHA-256 account/user
fingerprint. Each accepted receipt persists that fingerprint with its backend,
thread and turn ID. Reads reject a changed actor before network access; token
renewal under the same actor is allowed. Restart retains the pin. Existing
native receipts without a pin require explicit recovery, not automatic adoption
of the current login. No tokens, cookies, refresh tokens, or user messages are
stored in receipts or diagnostics.

The combined migration history keeps published Slack migration 025 and checkpoint
migration 026, with Cloud actor pins in migration 027. Databases from the earlier
CLI deployment recorded auth as `025_cloud_auth_actor.sql`; startup atomically
moves that known migration receipt to 027 without reapplying its SQL or changing
its original timestamp. Unknown or conflicting migration identities fail closed.

For the installed modern product configuration use exact ID
`00000000-0000-4000-8000-000000000000~asenvcfg_a65b198fa65481919c15a614659f90a1`
and `FACTORY_CODEX_CLOUD_BASE_BRANCH=main`. Its configured extra repository does
not expand the factory's existing nine-repository allowlist. Before reservation,
`envs` must uniquely expose the exact configuration ID to the local CLI. This
is a local CLI/access readiness check only. The tool resolves the latest ready
configuration and has no branch or exact-version pin. `version_id` is descriptive,
not a required environment-version or main-ref attestation. The environment
start ref is separate from PR target bases: Cloud uses the same per-repository
staging/main policy as the local publisher, not a blanket `main` target.
Historical PRs are context, including merged, closed, or multiple references.
All software work uses the stable task branch and reuses its open PR or creates
a fix PR. The independent GitHub owner remains authoritative for publication
identity and head preservation. Already-reserved original-PR repair snapshots
are quarantined for explicit recovery, never silently retargeted; shipped
attempt-UUID snapshots retain their original branch semantics.

`exec --env ID --auth-actor FINGERPRINT [--model MODEL] -` receives the complete role/task/target prompt
over stdin, without `--wait`. The adapter requires both created-thread and
accepted-turn JSON documents; partial creation/nonzero exit is quarantined,
never blindly retried. `list --limit 100` corroborates `environmentConfigId`,
not the display name. The tool has no pagination: absent rows or older rows
without configuration metadata leave the accepted receipt fenced pending
recoverable evidence, not successful or resubmitted. Once corroborated, a
known thread falling outside that recent list still reconciles through `status`
with the persisted actor, thread and exact submitted turn. A different latest turn,
no-turns, failure/interruption, unknown status or malformed response fails closed.
Status messages and raw stdout/stderr are discarded, never used as completion
evidence, logged or persisted. Existing 120-second/2-MB process bounds apply.

The bridge uses Node's HTTP/WebSocket transport and the existing Valibot
dependency. No Python, browser, Keychain helper or new transport dependency is
required. It is an internal Cloud API integration, not a promise of a supported
public API. Local credential readiness does not authenticate a deployed
coordinator: provisioning its own CLI OAuth session remains a separate decision,
and personal auth files must not be copied into images or committed.
No live Cloud submission is needed for offline verification.

For EC2 QA only, set `FACTORY_QA_WORKER_ID`, `FACTORY_QA_INSTANCE_ID`,
`FACTORY_QA_WORKER_REGION`, and `FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN`. The mailbox is
derived as `/product/factory/workers/<worker-id>/bootstrap`; the worker ID and IAM
policy must match. Require `FACTORY_WORKER_TRANSPORT=work-order`, a private
CA-trusted `FACTORY_WORKER_URL` HTTPS origin, and the HTTPS listener's port,
certificate, and key. Management HTTP stays loopback-only. EC2 `running` is not
worker readiness: the worker must authenticate and acknowledge the exact lease.
Accepted results alone do not authorize stopping the host; same-boot cleanup
acknowledgement is also required.

Set `FACTORY_QA_EVIDENCE_MODE=s3`, `FACTORY_QA_EVIDENCE_BUCKET`, and
`FACTORY_QA_EVIDENCE_REGION` on both coordinator and QA worker. Credentials use
the standard AWS chain. The worker uploads artifacts and reports before the
manifest; the coordinator checks the namespace, manifest and object hashes,
lengths, and uploaded report's agreement with the callback before accepting
completion. A passing callback cannot use unavailable or incomplete evidence.
The draft assumes a fresh unversioned bucket; enabling versioning also requires
reviewed object-version read permissions and noncurrent-version retention.

### Local validation without launching AWS

The CLI does not load `.env` automatically. Keep `.env.example`'s `local`
defaults for ordinary local runs. The real-process integration tests provide
their own synthetic credentials, loopback AWS endpoints, and fake Cloud/GitHub
executables; do not substitute live credentials or enable production remote
mode merely to run them.

```sh
pnpm check
pnpm exec vitest run src/dispatcher/codex-cloud-dispatcher.integration.test.ts
pnpm exec vitest run src/dispatcher/codex-new-cloud.integration.test.ts \
  src/dispatcher/codex-native-cli.integration.test.ts \
  src/dispatcher/local-qa-admission.integration.test.ts
pnpm exec playwright test tests/api/codex-new-cloud-startup.spec.ts \
  --project=api --workers=1
pnpm exec playwright test tests/api/qa-ec2-control-plane.spec.ts \
  tests/api/qa-remote-evidence.spec.ts --project=api --workers=1 --retries=0
```

These checks prove deterministic local boundaries, not Cloud access or an AWS
deployment. The [deployment prerequisites](coordinator-deployment.md#aws-provisioning-and-qa-prerequisites)
cover runtime access, private DNS/TLS, IAM/KMS, credentials, evidence retention
and clean-stop gates. Initial QA-slot apply starts a running, billable instance;
neither apply nor a live Cloud task is part of offline verification.

## Named local agents

Each named agent uses `<name>.json` from this directory. The factory reads and validates the
file when a new invocation starts; changes do not affect a run already in progress. Set
`FACTORY_AGENT_CONFIG_ROOT` to use a different authoritative directory. Changing an isolated
worktree's config does not change the authoritative copy until those edits are brought over.

The shipped roles are `software` (implementation and general conversation) and `qa`
(testing, verification and QA clarification). Jev prefers software for greetings or unclear
intent and QA for testing requests, choosing only currently eligible roles. Custom roles can
still use the supported config contract; no analyst role is shipped.

Existing analyst conversations retain their saved analyst config snapshot. Removing that
config does not turn them into software conversations or reselect their role on follow-ups.
Start a new Slack thread or local conversation to use the current software/QA setup.

- `instructions`: optional configured prose for custom named roles, absent from QA/software
  JSON configs. QA/software load their current
  shared/role Markdown instead, even when resuming a saved config. Guidance is supplied as
  **user prompt** content, not a Codex system/developer instruction. Task details and result
  handling belong to the invocation.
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
  and task/PR branches for structured software work; `product-qa` prepares the deployment workspace
  for structured QA, but uses private scratch space for conversation.
- `invocations`: a nonempty set of supported code-owned input/completion pairs. `structured-qa`
  takes `qa-task-snapshot` and completes through `qa-evidence-report` (only on `product-qa`);
  `structured-software` takes `software-task-snapshot` and completes through `github-pr`
  (only on `product-software`); `conversation` takes `message` and completes through `reply`
  (on any supported workspace). `product-qa` still requires structured QA and forbids structured
  software. Invalid combinations fail config validation before launch.

Invoke a named conversational assistant locally with:

```sh
pnpm factory agent run software --message-file /path/to/request.md
pnpm factory agent run qa --message-file /path/to/question.md
```

This reads the current config and returns a reply plus the path of a private `reply.txt` artifact.
Runs have unique `0700` directories under `.factory-runs/` (or `FACTORY_AGENT_RUN_ROOT`), and
remove the run directory on failure. A `product-software` message checks out fresh product main
branches; it does **not** publish PRs. No persistence or follow-up session is implied.
QA text invocations can answer or clarify; they do not directly execute checks or produce
accepted QA results.

The coordinator's transport-independent `AgentTurnRunner` exposes one text-turn contract:
agent name, message and optional saved session reference in; saved session reference and
reply out. Slack uses this contract for every role. QA can reply without creating work, or
request the regular QA workflow through a validated run action. That workflow retains its
deterministic evidence gate, exact accepted report and QA-only task policy. Its authoritative
outcome is checkpointed into the same Codex conversation before delivery. A conversational
model reply is never substituted for an accepted verdict or public report link.

The existing one-shot and raw `agent conversation` CLI commands provide basic text
conversation, not the coordinator's QA run bridge. They do not queue QA tasks. The shared
runner is currently wired into the coordinator through Slack; adding another transport
does not require another QA normalizer.

### Operating bounds

- Conversation messages and replies: 1 MiB UTF-8 each; remote JSON bodies:
  8 MiB, including escaping and metadata.
- Persistent Codex checkpoints: 256 MiB, streamed to/from S3. Migration 026
  upgrades existing SQLite constraints without resetting sessions or live claims.
- Named/conversation agent execution: two hours by default. Set
  `FACTORY_AGENT_RUN_TIMEOUT_MS` to a positive timer-safe integer to override.
- Native Cloud prompts: 16 MiB. Thread discovery follows cursor pagination;
  page size 100 is a transport parameter, not a total history cap. Auth actor,
  cursor-loop checks and command deadlines remain enforced.
- QA evidence: 256 MiB per artifact, 2 GiB total artifacts, 10,000 files.
  Reports/manifests have a separate 16 MiB metadata bound. Media upload and
  independent S3 verification stream bytes; immutable keys, hashes, versioned
  manifest readback and manifest-last publication remain required.
- Evidence delivery failure remains blocked, but retains sanitized check
  results and the original summary rather than replacing them with an empty report.

For a structured software worker, `FACTORY_SOFTWARE_WORKSPACE_ROOT` is a
parent directory, not the job's checkout. Each attempt gets its own private
`0700` directory beneath it; the worker reports the attempt result before
removing that directory. A cleanup error cannot turn an already accepted
publication into a failed attempt, but leaves the directory behind and makes
the worker exit with an error. Normal completed attempts have separate
working trees; abrupt process or host termination can still leave an orphan.
This does not isolate the worker's home directory or credentials. A reused
host still needs a recovery-time orphan cleanup and per-job credential plan
before it can run real work.

For a resumable **local** conversation, export `FACTORY_AGENT_SESSION_BUCKET=example-factory-sessions`,
`FACTORY_AGENT_SESSION_REGION=us-east-2`, `FACTORY_DATABASE_PATH=<private SQLite path>`,
and AWS credentials through the standard chain (for example `AWS_PROFILE=product` after `aws login`).
The CLI does not automatically load `.env`. Then use:

```sh
pnpm factory agent conversation start software --message-file /path/to/request.md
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

On 2026-09-28 a one-time, disposable **stopped-worker** experiment was
inconclusive. A `t3.small` reached SSH with Node and pnpm installed 87.6 seconds
after launch; source and production dependencies were then staged. A synthetic
job marker was cleaned before a second job on the same running host. After
stop/start, the proof's combined SSH, current-boot readiness marker, and
workspace-clean check did **not** pass within 10 minutes. That timeout does not
establish whether EC2 boot, SSH access, the preparation service, or the check
itself failed. An initial attempt stopped before measurement and a subsequent
attempt failed at console-output verification; neither supplies a warm-start
sample. All three proof instances, their root disks, temporary security groups,
and SSH key pairs were removed. No pool, worker lifecycle, or recurring cloud
test was added. Do not treat 87.6 seconds as a warm-start measurement or
promise a startup target without a diagnosed stop/start proof.

Two further disposable attempts on 2026-09-28 also stopped **before**
stop/start. Proof `factory-worker-proof-00000000-0000-4000-8000-000000000000`
reached EC2 running and published a console SSH host-key fingerprint but
timed out verifying the scanned key. Proof
`factory-worker-proof-00000000-0000-4000-8000-000000000000` timed out
observing EC2 running; API errors and observed instance states were not
captured, so its cause is unknown. Both instances were terminated and
independent tag inventories found no proof root disks, security groups, or
key pairs. The temporary proof script was removed. Capture bounded EC2
state/API observations and SSH verification diagnostics **before** another
billable attempt; neither run measured warm readiness.

On 2026-09-29, one more disposable proof
`factory-worker-proof-00000000-0000-4000-8000-000000000000` observed
EC2 `running` 9.67 seconds after launch, verified the console ED25519 host
key, and successfully ran an initial SSH command at 173.89 seconds. Worker
source transfer and production dependency installation completed by
190.24 seconds. The next SSH command and three bounded diagnostics timed
out; the cause remains unknown. No synthetic job finished, and the host
was never stopped or restarted, so **neither cold-ready nor warm-ready
latency was measured**. The instance was terminated, and independent
tagged-resource checks found no data disk, ENI, security group, or key pair.
The one-off script and SSH key were removed. Diagnose the SSH/network
failure before authorizing another billable run; do not infer readiness
from EC2's `running` state.

Read-only CloudTrail follow-up found that the operator's AWS API source IP
changed repeatedly while the temporary security group permitted SSH from
only the original `/32`. This is consistent with later SSH connections
being dropped, but CloudTrail does not record their packet source and no
VPC flow log was enabled, so it is not a proven root cause. The guest
console showed normal boot and clean shutdown, not an obvious crash. Do
not broaden the SSH allowlist to hide this boundary; prefer a separately
approved no-inbound worker management path such as SSM for another proof.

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
invocation, and completion adapters; it does not register a new event source. Slack Socket Mode,
Jev selection, saved thread bindings and regular QA report-link output are described in
[`SLACK_SETUP.md`](../SLACK_SETUP.md). EC2-per-turn orchestration and custom triggers remain
unimplemented. Slack conversations currently execute on the coordinator through Codex CLI.

## Disposable stopped-worker preparation proof

On 2026-09-29, one owner-approved, no-inbound SSM-managed `t3.small` proof
(`ProofId=factory-proof-00000000-0000-4000-8000-000000000000`) reached
**prepared readiness in 106.8 seconds from cold launch** and **28.09 seconds
from restarting the same stopped instance**. Fresh successful SSM commands
confirmed distinct boot IDs, the pinned existing ECR image
`sha256:449485add6ff85511ad9364b7b5f50d3ea043d310545f94c9f619d39cac64a63`,
production dependencies, a worker module import, and an empty synthetic
attempt directory on each boot. The instance ID remained
`i-0123456789abcdef0` and its encrypted root volume remained
`vol-0123456789abcdef0` across stop/start.

- Cold boot ID `00000000-0000-4000-8000-000000000000`; SSM command
  `00000000-0000-4000-8000-000000000000`.
- Warm boot ID `00000000-0000-4000-8000-000000000000`; SSM command
  `00000000-0000-4000-8000-000000000000`.

The proof used no inbound SSH, S3 source upload, task credentials, or real
job. The pinned image contains **older committed code**, not the current
work-order changes. The instance was terminated; a separate read-only tag
inventory found no proof-owned root volume, ENI, security group, IAM role,
profile, or policy. The [one-time proof harness](../tools/ssm_worker_proof.py)
and its [offline contracts](../tools/test_ssm_worker_proof.py) require
explicit execution opt-in and do not provision a retained worker. These
timings measure prepared-host startup **once**, not an availability target,
real task execution, or safe automatic reuse. A retained worker still needs
an exclusive instance lease, credential handoff, verified cleanup/stop, and
the private coordinator connection.

## Offline reusable-worker lease boundary

The `reusable_workers` SQLite record binds one logical worker and pinned EC2
instance ID to an attempt and increasing lease generation. Reserving a queued
work order and changing that worker from `stopped` to `starting` share one
transaction; a coordinator restart cannot forget the start intent or assign
the same worker again. A matching new boot ID moves it to `running`. An
accepted task result **does not free the host**: matching-boot cleanup
acknowledgement records stop intent, and the caller must independently verify
that the pinned EC2 instance is stopped before clearing the lease. Unknown
starts, unexpected boots, and interrupted work remain quarantined, with late
callbacks fenced. The process-level synthetic
`tests/api/worker-lease.spec.ts` attaches a nonsecret restart receipt.

This is an **offline lease and HTTPS contract**, not a production EC2 launcher
or proof that an instance stopped. The authenticated boot/cleanup routes below
accept attempt-token claims, but there is no real worker boot service, actual
EC2-state observer, retained worker, or automated recovery of an interrupted
workspace. Do not call the stop-confirm method from a task-result callback
or use this record to dispatch real remote work until those boundaries have
separate verification.

## Offline SSM worker bootstrap contract

`src/worker/ssm-bootstrap.ts` defines one fixed Parameter Store path per
worker: `/product/factory/workers/<worker-id>/bootstrap`. Publishing requires
an explicit KMS **key ARN** and writes a `SecureString`
containing only `{attemptId, bearerToken}`; task data remains behind the
authenticated HTTPS work-order GET. The host reads only the current parameter
with decryption. After an independently confirmed stop, the coordinator
overwrites the slot with an inactive marker, not a new task, and cannot clear
the lease unless the returned SSM version is newer than the active version.
Boot acknowledgement must present a matching, durably recorded published
version; an unrecorded write or mismatch quarantines the attempt. The mailbox
owns an SSM client with retries disabled for non-idempotent writes, even if
the supplied client configuration includes a retry strategy. Unknown SSM
writes must leave the lease held until reconciled, never trigger a blind retry
or reassignment. Worker IDs use the same restricted format at lease
registration and in the fixed parameter name; reject an invalid ID before
reserving work.

The synthetic `tests/api/worker-bootstrap.spec.ts` exercises the real SSM
SDK against a loopback fake endpoint and attaches a **nonsecret** receipt. It
does not call AWS, create a CMK, or verify that an ARN identifies a
customer-managed rather than AWS-managed key. Provisioning must establish
dedicated CMK ownership and its IAM/KMS policy. Overwriting a `SecureString`
does **not** erase older versions: future worker IAM must deny
`GetParameterHistory`, and the coordinator must review stale-slot recovery
and retention before deployment. The SDK mailbox is not wired to an EC2
launcher or a real worker boot service; no worker can run a remote job from
this contract yet.

## Offline worker lifecycle HTTPS boundary

Only the restricted worker HTTPS listener accepts
`POST /tasks/:taskId/:workType-attempts/:attemptId/boot` with
`{workerId, bootId, bootstrapVersion}` and
`POST /tasks/:taskId/:workType-attempts/:attemptId/cleanup` with
`{workerId, bootId}` (`workType` is `software` or `qa`). Both require the
matching task/attempt/work-type bearer token and a current matching worker
lease. The coordinator derives the lease generation from SQLite rather than
accepting a worker-supplied generation. Boot acknowledgement requires the
recorded mailbox version; a mismatch quarantines the attempt. Cleanup
acknowledgement only records stop intent after an accepted result for that
attempt and a cleanup claim matching the acknowledged boot ID; it does not
release the worker. The result callback itself carries **no boot identity**:
a token holder can submit a result before boot acknowledgement, so this
contract does not establish that the result came from the reported boot.
The required `tests/api/worker-lifecycle.spec.ts` exercises these routes through
a real coordinator and synthetic HTTPS worker process with a nonsecret receipt.

These messages are claims by whoever holds the attempt token, not hardware
attestation or proof that files were deleted. The boot runtime and injected
start/stop coordinators below are **not installed** on a retained worker or
wired into `src/api/main.ts`: there is no live EC2 adapter, verified remote
workspace-cleanliness evidence, independent live stop observation or automatic
interrupted-workspace recovery. Do not assign remote jobs or call
`confirmReusableWorkerStopped` from a cleanup callback.

## Offline stopped-worker cycle

`ReusableWorkerStartCoordinator.startNext` reserves the worker and pinned work
order, publishes `{attemptId, bearerToken}` to its fixed SSM mailbox, records
the returned version and asks an **injected** control plane to start the pinned
instance. Unknown SSM/Start responses quarantine instead of releasing a
reservation or retrying blindly. `runReusableWorker` is a one-attempt boot
runtime: it reads that slot, verifies TLS when fetching the work order, sends
boot acknowledgement, runs the existing software or QA child, then sends
cleanup acknowledgement only after normal child completion. Its process
entrypoint accepts static worker ID and coordinator HTTPS origin; bearer tokens
are read from SSM, not passed as command-line arguments.

The worker HTTPS listener can optionally hand a **newly accepted** cleanup
acknowledgement to `ReusableWorkerStopCoordinator` after flushing its response.
That coordinator requests one Stop for the pinned instance, independently
describes it as stopped, writes a newer inactive mailbox marker, and only then
releases the lease. Recovery observes the instance read-only; an old `stopping`
lease must not be used to replay Stop after coordinator restart because there
is no durable “Stop sent” record. A failed or ambiguous operation holds or
quarantines the lease for manual reconciliation.

The required `tests/api/reusable-worker-cycle.spec.ts` composes these real
factory components with **fake local SSM and EC2 responses**. Its nonsecret
receipt shows two separate synthetic software attempts using the same
instance ID, increasing lease generations and an inactive mailbox between
attempts. Separate required process tests cover uncertain start, rejected
boot, interrupted child, stop observation and HTTPS callback routing. This
proves an offline protocol, **not** a live worker, a true EC2 stopped state,
clean-workspace attestation, result-to-boot provenance, or deployed IAM/TLS.
The current `src/api/main.ts` still selects local launchers; enabling remote
dispatch requires a separately reviewed AWS adapter, host installation and
deployment plan. No AWS interactions belong to these offline tests.

## Coordinator deployment drain

Use the factory-owned [`factory deploy coordinator`](coordinator-deployment.md)
command for an approved immutable-image rollout onto an existing prepared host.
Terraform owns the generic host and data mount, not application selection/startup.
The command's first-install/replacement, migration refusal, admission-paused health
gate, limited pre-admission rollback and uncertain-SSM recovery are documented there.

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

This API is a coordinator admission and local-process guard, **not by itself** an AWS deployment pipeline
or remote EC2 worker lifecycle tracker. Before remote workers are introduced, the launcher
must report their actual termination as well as their result; a recorded callback alone is
not proof that the worker exited. Direct CLI access to the coordinator's SQLite file bypasses
this guard and is not a supported deployment path. The deployed coordinator does not yet
start conversation turns; when it gains that ability, its admission and in-memory reply
lifecycle must join this drain before enabling conversation deployments.

## Worker-only HTTPS and work-order proof

The coordinator can optionally start a second HTTPS listener by setting
`FACTORY_WORKER_HTTPS_PORT`, `FACTORY_WORKER_TLS_CERT_PATH`, and
`FACTORY_WORKER_TLS_KEY_PATH` together. Store the certificate and private key outside Git
and `.env`; the key must be readable only by the coordinator. With these variables absent,
the listener is disabled. It binds `127.0.0.1` by default. Inside a Docker bridge,
`FACTORY_WORKER_HTTPS_HOST=0.0.0.0` requires publishing **only its port** on the host's
private interface and restricting ingress to the worker security group; never publish
the unauthenticated management HTTP port outside host loopback.

The listener accepts authenticated `POST` callbacks for software and QA attempts,
including software publication progress, plus authenticated `GET /work-orders/:attemptId`
for a live reserved attempt. Task creation, dispatch, other task/report reads,
conversation routes, and deployment control remain unavailable. The existing HTTP
API is unchanged. **Enabling HTTPS alone does not redirect workers:** local transport
remains the default, with result URLs from `FACTORY_COORDINATOR_URL` (HTTP by default).
For a local callback proof, point that URL at the worker HTTPS listener and supply
`NODE_EXTRA_CA_CERTS` with the trusted CA or exact self-signed test certificate.

An explicit `FACTORY_WORKER_TRANSPORT=work-order` opt-in also requires the HTTPS
listener and `FACTORY_WORKER_URL=https://<verified-hostname>:<worker-port>`.
The local software/QA launchers then send an attempt locator and bearer token, not
the task, over their private stdin; the worker fetches its immutable SQLite task/QA
snapshot over HTTPS. A lost worker before its terminal result leaves the reservation
quarantined and its token fenced until manual recovery; neither retry nor workspace
reclamation is automatic. This mode **still spawns local processes on the coordinator**,
not stopped EC2 workers. In every mode, verify the URL certificate and hostname with
`NODE_EXTRA_CA_CERTS`; never set `NODE_TLS_REJECT_UNAUTHORIZED=0`.

```sh
pnpm exec playwright test tests/api/worker-https.spec.ts --project=api --workers=1 --retries=0
pnpm exec playwright test tests/api/work-order-process.spec.ts --project=api --workers=1 --retries=0
FACTORY_CONTAINER_SMOKE=1 pnpm exec playwright test tests/api/worker-docker-boundary.spec.ts --project=api --workers=1 --retries=0
```

The required coordinator-image CI check runs these focused E2Es before publishing
an image. They use synthetic SQLite tasks and temporary certificates, attach
nonsecret receipts, and clean up their data and Docker resources; they do not create
AWS resources. The Docker test requires a Docker daemon and a host RFC1918 IPv4
interface. The [QA deployment prerequisites](coordinator-deployment.md#qa-slot-not-yet-deployed)
still require reviewed DNS, SG, certificate/key delivery and rotation, plus
lease recovery and credential bootstrap before EC2 can receive jobs.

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

### Runtime CLI packaging and operator gate

Build with `docker build --platform linux/amd64 -t <local-image-tag> .`, including on an ARM
development host (which needs Docker's amd64 emulation). The image is **not** an ARM deployment
artifact: its CLI download stage rejects other target architectures rather than mixing an ARM
Node/SQLite runtime with amd64 tools. Node remains `22.21.1-bookworm-slim`; production pnpm
dependencies and the native SQLite addon are built for the same target platform.
The nonsecret named-agent JSON configs are packaged at `/app/agents`, so the default
`loadAgentConfig("software")` resolves the supported structured-software invocation without
a host-side config mount. These role configs are not CLI identity or authentication files.

The image provides `/usr/local/bin/codex` (`codex-cli 0.159.2`) and `/usr/local/bin/gh`
(`gh version 2.91.0`), also available on `PATH`. The `Dockerfile` downloads the fixed upstream
GitHub release assets `openai/codex`'s `rust-v0.159.2/codex-x86_64-unknown-linux-musl.tar.gz`
and `cli/cli`'s `v2.91.0/gh_2.91.0_linux_amd64.tar.gz`, checking each against a committed
SHA256 before extraction. Codex uses its standalone musl binary; GitHub CLI uses its amd64
release binary. Download tooling stays in the build stage; the runtime includes public CA roots
for verified HTTPS. No login, model invocation, or Cloud task is part of the build.

The runtime user is `node` (UID/GID 1000), with `HOME=/home/node`. Its empty `.codex` and
`.config/gh` directories are owned by that user and mode 700. Operators must provision
runtime-only authentication separately, using suitably protected config/secret mounts or
supported environment injection; mounted directories must remain usable by UID 1000.
Defaults are `/home/node/.codex` for Codex and `/home/node/.config/gh` for GitHub CLI;
`CODEX_HOME` and `GH_CONFIG_DIR` overrides must likewise point at user-accessible directories.
Never put tokens, login files, or private config in the build context or image layers.

**Packaging is not identity verification.** Before opting into Cloud dispatch, the operator
must verify the intended Codex account's Cloud access and environment/repository/branch
permissions, and separately supply the intended GitHub identity and least-privilege repository/PR
read permissions for observation. A successful `--version` or help command proves neither.
The image does not authenticate either CLI or opt into Cloud mode; the default local mode and
loopback binding are unchanged. Local agent execution also needs its own operator-provided
authentication and workspace tooling; this proof does not certify a complete worker environment.

With Docker running, exercise a real container replacement and inspect the attached synthetic
receipt:

```sh
FACTORY_CONTAINER_SMOKE=1 pnpm exec playwright test \
  tests/api/coordinator-container.spec.ts --project=api --workers=1
```

This opt-in test builds a uniquely tagged disposable amd64 image, first runs both CLI versions
and `codex cloud exec --help` / `gh --help` as the image user with `--network none`, checks
writable config directories and absence of default login files, loads the default software
config and requires its structured-software invocation, and attaches a nonsecret
`coordinator-runtime-tools-receipt`. It makes no model, authentication, or Cloud request.
It then creates an isolated named volume, starts a coordinator, stores a synthetic task, drains
and removes that container, then starts a new container with the same volume and verifies the
task survived. It removes the volume, image, and containers afterward. The test explicitly binds
the API to the container interface but
publishes it to the host's loopback **only**. The deployment-control port stays on the
**container's** loopback and is accessed through `docker exec`, not `docker -p`.

Image publishing requires the `AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN` GitHub repository variable
from the infrastructure Terraform output; no AWS access key is stored in GitHub. ECR tags
include the commit, workflow run ID, and attempt to work with immutable tags on reruns.
The Actions job summary records the exact ECR `repository@sha256:...` digest for later
deployment. This workflow does not package or update remote workers.

## Coordinator EC2 host proof

This is an **opt-in legacy isolated host proof**, not the managed deployment
command or its validation gate. It inspects the existing service but manually
replaces only its own uniquely named proof containers. Do not run it against an
arbitrary new managed deployment; use the factory command's local proof and a
separately approved disposable AL2023 rollout gate described in
[`coordinator-deployment.md`](coordinator-deployment.md).

The infrastructure repository's `AWS/factory-coordinator-host.tf` defines one SSM-managed
host, with no inbound traffic and an encrypted EBS volume for SQLite. After its separate
Terraform plan and apply are approved, copy the `factory_coordinator_instance_id`,
`factory_coordinator_data_volume_id` Terraform outputs and the separately approved
image publishing digest into these variables in your local shell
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

## One-time disposable coordinator rollout proof

On 2026-09-28, this one-time proof passed on disposable instance
`i-0123456789abcdef0` with encrypted data volume `vol-0123456789abcdef0`.
The opt-in Playwright receipt recorded a failed missing-digest preflight, successful
drain-aware switch from
`sha256:449485add6ff85511ad9364b7b5f50d3ea043d310545f94c9f619d39cac64a63`
to `sha256:0000000000000000000000000000000000000000000000000000000000000000`,
queued-task persistence across restart and return to the initial digest, and
synthetic-task cleanup. SSM command `00000000-0000-4000-8000-000000000000`
separately verified a **different boot ID**, the selected candidate digest,
the intended EBS mount, and a responding API after reboot. The instance was
terminated and both its root and proof data volumes were confirmed absent.
The retained coordinator and its volume were unchanged.

The temporary rollout tool and test were used for this **one-time** proof and are
not the current factory deployment command and were not shipped as a CI job. A lost SSM
`send-command` response could otherwise leave a command running without a known
ID; inspect SSM history before considering any retry. The proof host's release
pointer survived reboot but was destroyed with that host. The retained host
was not changed by that proof. The current factory-owned command is documented in
[`coordinator-deployment.md`](coordinator-deployment.md); it has not been used for
a live rollout, does not provide backup/restore or migration rollout, and refuses
worker HTTPS configuration pending its separate reviewed rollout.
