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
