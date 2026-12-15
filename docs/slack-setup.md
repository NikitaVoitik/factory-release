# Slack conversations with factory

Factory receives Slack events through Socket Mode. On a new mention, coordinator-hosted Jev
uses Codex CLI to select a supported named agent from the thread up to that mention. Subsequent user replies use the saved
thread binding; Jev does not select again. No OpenAI/Anthropic API key is required.

Jev always chooses an eligible agent, even for greetings or unclear requests. It prefers
software for greetings or unclear intent and QA for testing/verification when eligible;
the selected agent can clarify the user's intent. Missing agents, invalid output and
failed Codex invocations still fail explicitly rather than inventing a selection.

## Slack app

Create a custom app at <https://api.slack.com/apps> and install it into the workspace.
Free Slack supports this integration, subject to its app and history limits.

- Enable Socket Mode and generate an app-level token with `connections:write`.
- Bot scopes: `app_mentions:read`, `chat:write`, `channels:history`, `users:read`.
- For private channels, also add `groups:history`.
- Subscribe to `app_mention`, `message.channels`, and, if needed, `message.groups`.
- Invite the bot into each allowed channel.
- For images sent to agents, also add `files:read`. A turn reads the thread
  with `conversations.replies` (covered by the history scopes) and downloads images with
  `files:read`. Without `files:read`, the agent is told which images it could not receive.
- Reinstall the app after changing OAuth scopes.

Socket Mode needs neither a public coordinator URL nor a signing secret. The app-level token
opens the event connection; the bot token identifies the bot and posts thread replies.

## Coordinator environment

Supply tokens in a machine-local environment or secret manager, not in Git or shared evidence.

```sh
export SLACK_BOT_TOKEN='xoxb-...'
export SLACK_APP_TOKEN='xapp-...'
export FACTORY_SLACK_WORKSPACE_IDS='T_WORKSPACE'
export FACTORY_SLACK_ENABLED=1
```

Approved workspace IDs are comma-separated. Slack remains disabled unless
`FACTORY_SLACK_ENABLED=1`, even when tokens exist. An enabled but incomplete
credential/workspace configuration fails before opening the event connection.

Only full members of an approved workspace can drive Factory. Before accepting a
mention or thread reply, Factory looks up the sender with `users.info` and ignores
guests (single- and multi-channel), Slack Connect users from other organizations,
deactivated accounts and bot users. Ignored messages are ACKed and logged, never
routed to an agent, and the sender sees no reply. A decision is cached per user
for five minutes, so a promotion, demotion or deactivation takes effect within
that window. If Slack cannot answer the lookup, the event stays unACKed for
redelivery rather than being admitted. The coordinator checks `users:read` at
startup and refuses to start without it.

Factory accepts delivered mentions in every channel inside the approved
workspaces. There is no channel admission setting. Invite the bot into each
channel, including private channels, and keep the scopes and event subscriptions
above. This policy does not join channels or grant new Slack access. It does not
require `channels:read` or `groups:read` discovery scopes. Workspace, bot/self,
subtype, DM, deduplication and thread rules still apply.

The new code ignores an obsolete `FACTORY_SLACK_CHANNEL_IDS` value, so restoring
an older configuration cannot reintroduce channel restrictions. Until this code
is deployed, keep the legacy S3 runtime value as `*`: older installed images
require that field. Removing it before updating those images prevents startup.
The S3 value is unrestricted; the running coordinator loads it on its next
controlled start, not immediately when S3 changes.

The coordinator also needs:

- `FACTORY_DATABASE_PATH`: existing coordinator SQLite, containing migration 025.
- `FACTORY_AGENT_SESSION_BUCKET` and `FACTORY_AGENT_SESSION_REGION`: private S3 checkpoints.
- Existing local Codex authentication; optionally `FACTORY_CODEX_EXECUTABLE` and
  `FACTORY_CODEX_MODEL` for Jev. Named agent execution uses its own configuration.
- The regular QA dispatcher/worker configuration to execute QA runs. QA can answer
  questions and clarify requests without an execution backend.
- For shared staging login, set `PLAYWRIGHT_MCP_SECRETS_FILE` to an absolute path to a
  machine-private dotenv file outside the repository, containing `PRODUCT_STAGING_QA_EMAIL`
  and `PRODUCT_STAGING_QA_PASSWORD`. Restrict the file to its owner (mode `0600`).
  The QA adapter forwards only the path to Playwright MCP. QA passes these literal names
  as `browser_fill_form` values; MCP resolves them without returning the credentials.
  Never commit or attach the file. Raw browser recordings can still contain secrets;
  retain only evidence processed by the existing QA artifact sanitization.
- For QA report links, verified S3 evidence configuration and
  `FACTORY_QA_EVIDENCE_PAGE_ORIGIN` (the control panel origin; see
  [`NOTION_QA_EVIDENCE.md`](notion-qa-evidence.md)). Links open the panel's public evidence
  page for that exact attempt. Report text is not automatically PII-safe. Notion credentials are
  not required for Slack delivery.

Start with `pnpm factory:server`. At startup, `auth.test` must identify a workspace in the
allowlist. The coordinator opens Socket Mode only after its HTTP server is listening.

## Conversation behavior

1. Mention the bot with the initial request.
2. Jev chooses a currently supported, available agent from its configuration.
3. Factory binds the workspace/channel/thread to that agent and its existing session reference.
4. Reply in the thread without mentioning the bot again.

An active turn displays one thread message: “⏳ Choosing an agent…” followed by
“⏳ software is working…” with the selected role. Bound follow-ups go directly to
the working status. The saved reply or failure notice replaces that same message,
so completed turns leave no extra progress messages. Existing `chat:write` permission
is sufficient; no additional scopes or reactions are required.

Only software and QA are shipped.

Progress delivery is best-effort, with a five-second aborting request deadline. If a
status post or update fails, execution continues and the final answer uses a separate
message. This prevents an uncertain late status update from overwriting the answer,
but may leave an outdated status behind. A failed final update blocks the turn without
retrying or posting a second copy of the answer.
Status references are process-local, not a durable outbox or heartbeat. A hard crash
can leave an outdated working message; the restart/reconciliation notice takes precedence.

Each turn, and Jev's selection, reads the thread back from Slack, so they see the whole thread, not just
the messages that mentioned it: on the first turn, everything from the thread's root up to
the mention; on later turns, everything since the previous turn. This includes messages
written before Factory was mentioned or invited, "also send to channel" replies, and their
images (the turn's own images take the per-turn image budget first). Only full members'
messages are included, by the same rule as driving Factory; bot posts, Factory's own
replies and system events are left out. The parent channel is never read. If the thread
cannot be read, the turn runs on the delivered messages alone.

There is one active turn per thread. A turn captures its user messages; messages arriving
while it runs are batched into the next turn, with authors and exact Slack timestamps.
Messages are marked incorporated only after execution saves its result. Delayed deliveries
are not dropped merely because their timestamps precede the saved watermark.

All agents, including QA, receive the same plain-text turn through the shared
`AgentTurnRunner`. Slack only formats messages and posts replies; it does not normalize QA
tasks or choose QA execution behavior. Every agent uses the existing Codex conversation runner,
private S3 checkpoints and versioned SQLite session. This is coordinator-local execution,
not new EC2-per-turn orchestration or a Codex Cloud conversation backend.

QA can answer questions or ask for missing details without queuing work. Such replies are
labelled “QA conversation — no checks run.” Its saved conversation chooses a validated
reply or run action. A run enters the regular task/attempt/evidence flow, attributed to
the agent conversation rather than Slack. Subsequent runs refresh the same terminal QA task;
conversation context preserves requested checks and PR references.

QA has one worker slot. When a QA turn arrives while the slot runs other QA work, the
turn waits instead of failing: the thread shows “⏳ **qa** is waiting for the QA slot…”,
keeps its messages (follow-ups join the same turn) and resumes when the slot frees.
Waiting Slack turns and queued Notion/agent QA share one first-come line by the time each
started waiting, with no time limit. A waiting turn runs nothing, so it does not hold a
deployment drain, and it survives a coordinator restart. A turn that arrives at a
quarantined slot, or one whose physical state fails verification, is still blocked for an
operator. Recording the result of a QA run a conversation requested goes straight after
that run rather than to the back of the line.

Only the exact accepted attempt can produce its verdict and report link. The shared runner
records that authoritative result in the same saved conversation before returning it to Slack;
the model's acknowledgement cannot substitute a verdict or URL. If evidence or evidence page
configuration is unavailable, the reply says so rather than inventing a link. QA never creates
a Notion task or automatically queues software repair.

## Failure, restart and drain boundaries

There is no reply outbox or automatic reply replay. A saved result advances the incorporation
boundary before posting. A posting failure blocks the thread without rerunning the agent.
Factory surfaces errors in the coordinator log and makes one best-effort failure notice in
the Slack thread.

Execution failure or a restart during selection, execution or posting requires manual
reconciliation. Factory will not automatically replay potentially side-effecting work or
silently start a replacement session. Operator recovery/handoff commands are not part of
this slice; inspect durable thread state and the existing conversation/QA records before
intervening. A blocked thread does not resume merely because another user message arrives.

Older, unlanded QA thread bindings used a task ID as their session reference. They cannot
be resumed as Codex conversations automatically; manually reconcile them or start a new
thread. Do not reinterpret a task ID as a saved conversation.

Slack can deliver a follow-up before the initial mention. Such unbound thread replies are
staged without selecting an agent, then attached atomically when the mention arrives.
Staging is limited to 100 receipts per thread and 1,000 globally, with 24-hour eligibility.
Expired receipts are retained for manual reconciliation and count toward the cap.
Overflow/expiry errors are surfaced rather than silently acknowledging lost messages.
Use a dedicated, allowlisted factory channel initially; unrelated unbound threads can
consume staging capacity. Receipt retention/cleanup tooling is not included.

Deployment drain stops new Slack turn claims but keeps durable event admission.
Selecting/executing/posting claims prevent readiness; waiting QA turns do not, and they
resume after drain is cancelled or the replacement coordinator starts. Cancelling drain resumes pending turns.
If a Slack QA turn has queued work which drain prevents launching, cancel drain and let that
turn finish before draining again. Shutdown/restart is not an automatic recovery mechanism.

## Repeatable proof

```sh
pnpm exec playwright test tests/api/slack-flow.spec.ts tests/api/slack-qa.spec.ts --project=api --workers=1
```

For deterministic Socket Mode workspace and all-channel admission proof, run:

```sh
pnpm exec vitest run src/slack/socket-mode.test.ts src/slack/config.test.ts
```

These tests deliver synthetic envelopes through the real SDK client's event listener and
normalization path. They cover public/private channel admission, workspace and bot/self
rejection, ACK timing, deduplication and thread identity. Networking is stubbed; this does not
prove live Slack membership, scopes, subscriptions or delivery.

The Playwright tests above bypass Socket Mode channel admission. They exercise saved Codex
rollout continuity through synthetic CLI/S3/Slack boundaries,
and regular authenticated QA acceptance with independent S3 evidence verification. They attach
JSON receipts identifying the saved checkpoint and exact accepted report. These are offline
proofs, not a claim that real Slack event subscriptions, Codex authentication, or public bucket
policy have been verified in a deployment.

For a live-model check with fake Slack and local S3, use:

```sh
FACTORY_SLACK_ENABLED=0 FACTORY_LIVE_SLACK_CODEX=1 pnpm exec playwright test tests/api/slack-live.spec.ts --project=api --workers=1
```

This optional test requires a logged-in Codex CLI and performs real model inference.
Jev chooses between software and QA. A greeting selects software,
which then answers a synthetic analysis request and recalls a marker through its restored
session without reselection;
QA answers a question without starting checks. Slack HTTP posting and S3 checkpoint storage
remain local fixtures. This is a **text-only scratch fixture**: the software config is
overridden to `scratch` with only a conversation invocation, so it does not clone or read
private product repositories. Role configs omit MCP/plugin selections. This is not proof
of actual product-workspace provisioning, QA browser tools or a real QA run; real local
product setup must be validated separately. Authentication stays local and is not attached.
The Playwright report includes `live-slack-codex-receipt.json` with selections and thread replies.
Without `FACTORY_LIVE_SLACK_CODEX=1`, the test is skipped.

## Images

Replies that share files (`file_share` messages) are admitted like text replies, including
file-only replies. When a turn runs, Factory reads that thread's files from Slack by message
timestamp; file details in event payloads are not trusted and nothing about files is stored.

- **Software (Codex Cloud):** PNG, JPEG, GIF and WebP images are downloaded, checked by their
  bytes and attached to the Cloud turn (up to 8 per turn, 10 MiB each, 20 MiB in total).
  Private copies on the coordinator are deleted once the turn is submitted.
- **QA conversations (QA worker):** the same image types, up to 8 per turn and 4 MiB in total.
  They travel base64 in the worker's in-memory work (never in the database), are written to the
  turn's private directory for `codex exec --image`, and are deleted when the turn ends. Codex
  keeps them in the saved session, so later turns can refer back to them. A QA run started from
  the conversation receives only the text task, not the images.
- **Other agents:** images are not delivered; the agent is told how many were attached.
- Images beyond an agent's per-turn limit are not delivered and the agent is told.
- Other file types are named in the message but not delivered.
