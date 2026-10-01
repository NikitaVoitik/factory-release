# Slack conversations with factory

Factory receives Slack events through Socket Mode. On a new mention, coordinator-hosted Jev
uses Codex CLI to select a supported named agent. Subsequent user replies use the saved
thread binding; Jev does not select again. No OpenAI/Anthropic API key is required.

## Slack app

Create a custom app at <https://api.slack.com/apps> and install it into the workspace.
Free Slack supports this integration, subject to its app and history limits.

- Enable Socket Mode and generate an app-level token with `connections:write`.
- Bot scopes: `app_mentions:read`, `chat:write`, `channels:history`.
- For private channels, also add `groups:history`.
- Subscribe to `app_mention`, `message.channels`, and, if needed, `message.groups`.
- Invite the bot into each allowed channel.
- Reinstall the app after changing OAuth scopes.

Socket Mode needs neither a public coordinator URL nor a signing secret. The app-level token
opens the event connection; the bot token identifies the bot and posts thread replies.

## Coordinator environment

Supply tokens in a machine-local environment or secret manager, not in Git or shared evidence.

```sh
export SLACK_BOT_TOKEN='xoxb-...'
export SLACK_APP_TOKEN='xapp-...'
export FACTORY_SLACK_WORKSPACE_IDS='T_WORKSPACE'
export FACTORY_SLACK_CHANNEL_IDS='C_CHANNEL'
export FACTORY_SLACK_ENABLED=1
```

Workspace/channel allowlists are comma-separated. Slack remains disabled unless
`FACTORY_SLACK_ENABLED=1`, even when tokens exist. An enabled but incomplete configuration
fails before opening the event connection.

The coordinator also needs:

- `FACTORY_DATABASE_PATH`: existing coordinator SQLite, containing migration 025.
- `FACTORY_AGENT_SESSION_BUCKET` and `FACTORY_AGENT_SESSION_REGION`: private S3 checkpoints.
- Existing local Codex authentication; optionally `FACTORY_CODEX_EXECUTABLE` and
  `FACTORY_CODEX_MODEL` for Jev. Named agent execution uses its own configuration.
- The regular QA dispatcher/worker configuration to execute QA runs. QA can answer
  questions and clarify requests without an execution backend.
- For QA report links, verified S3 evidence configuration and
  `FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET` / `FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN`.
  The download bucket must match the evidence bucket.

The download origin must be HTTPS and expose only the approved `report.md` dataset.
All other evidence and session objects remain private. Public report text is not automatically
PII-safe. The existing deployment policy and unauthenticated download verification in
[`NOTION_QA_EVIDENCE.md`](NOTION_QA_EVIDENCE.md) apply to Slack too; Notion credentials are
not required for Slack delivery.

Start with `pnpm factory:server`. At startup, `auth.test` must identify a workspace in the
allowlist. The coordinator opens Socket Mode only after its HTTP server is listening.

## Conversation behavior

1. Mention the bot with the initial request.
2. Jev chooses a currently supported, available agent from its configuration.
3. Factory binds the workspace/channel/thread to that agent and its existing session reference.
4. Reply in the thread without mentioning the bot again.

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

Only the exact accepted attempt can produce its verdict and report link. The shared runner
records that authoritative result in the same saved conversation before returning it to Slack;
the model's acknowledgement cannot substitute a verdict or URL. If evidence or download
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
Selecting/executing/posting claims prevent readiness. Cancelling drain resumes pending turns.
If a Slack QA turn has queued work which drain prevents launching, cancel drain and let that
turn finish before draining again. Shutdown/restart is not an automatic recovery mechanism.

## Repeatable proof

```sh
pnpm exec playwright test tests/api/slack-flow.spec.ts tests/api/slack-qa.spec.ts --project=api --workers=1
```

The tests exercise saved Codex rollout continuity through synthetic CLI/S3/Slack boundaries,
and regular authenticated QA acceptance with independent S3 evidence verification. They attach
JSON receipts identifying the saved checkpoint and exact accepted report. These are offline
proofs, not a claim that real Slack event subscriptions, Codex authentication, or public bucket
policy have been verified in a deployment.

For a live-model check with fake Slack and local S3, use:

```sh
FACTORY_SLACK_ENABLED=0 FACTORY_LIVE_SLACK_CODEX=1 pnpm exec playwright test tests/api/slack-live.spec.ts --project=api --workers=1
```

This optional test requires a logged-in Codex CLI and performs real model inference.
Jev chooses between the configured analyst and QA roles. The analyst answers a synthetic
analysis request, then recalls a marker through its restored session without reselection;
QA answers a question without starting checks. Slack HTTP posting and S3 checkpoint storage
remain local fixtures. Text-only role configs omit MCP/plugin selections, so this does not
verify QA browser tools or a real QA run. Authentication stays local and is not attached.
The Playwright report includes `live-slack-codex-receipt.json` with selections and thread replies.
Without `FACTORY_LIVE_SLACK_CODEX=1`, the test is skipped.
