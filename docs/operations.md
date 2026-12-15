# Operations guide

This is the operator's guide: where behaviour is defined, how to run Factory locally, and
what an installation needs. For an overview, start with the [README](../README.md). Settings
that name an organization are listed in [configuration](configuration.md).

This repository runs the coordinator and agent runtimes that turn task snapshots into
software pull requests and independently verified QA reports. It also connects Slack
threads to named agents. Product code and product-specific tests live in the product
repositories; factory owns dispatch, durable workflow state, execution contracts and
handoff.

Start with [the control map](#where-to-change-prompts-and-behavior) to change how agents
act, [local development](#local-development) to work on factory, or
[infrastructure](#infrastructure-and-runtime-modes) to understand an installation.
This guide describes the checked-in implementation, not the health or configuration
of a particular deployed host.

## How work moves through factory

- **Structured tasks:** the [CLI](../src/cli/run-cli.ts) can admit a task directly or
  fetch a Notion page. The [coordinator](../src/coordinator/coordinator-runner.ts) also
  polls configured Notion tasks. It reads task snapshots and persists queues,
  attempts, PR references, results and delivery state in SQLite.
- **Software:** the dispatcher selects local execution or Codex Cloud. Completion
  requires task-correlated PR publication, rather than an agent's statement that it
  finished. The local [publisher](../src/worker/software-publisher.ts) owns GitHub
  publication; the [Cloud dispatcher](../src/dispatcher/codex-cloud-dispatcher.ts)
  independently checks open PRs on the assigned task branch. These invocation
  contracts differ from a conversational reply.
- **QA:** a local worker or pinned reusable EC2 worker prepares the selected product
  runtime, performs checks and finalizes an evidence package. The coordinator
  accepts the exact attempt's report only through the relevant validation contract;
  remote evidence is independently read back and verified from S3.
- **Review and repair:** Notion `Prepped` and `In QA` observations admit QA;
  `QA Failed` admits software repair. Successful pre-review QA moves toward `In review` until
  the latest relevant PRs are observed merged; `In QA` is the post-review QA trigger.
  Status updates are durable coordinator operations, not agent-authored claims.
  See [workflow persistence](../src/persistence/workflow-store.ts) and
  [status reconciliation](../src/coordinator/coordinator-runner.ts).
- **Slack conversations:** Socket Mode receives an initial mention; coordinator-local
  Codex selector **Jev** chooses an eligible named agent. Subsequent messages stay
  bound to that agent and conversation. Software can run in Cloud and QA on the
  reusable EC2 worker, or use local runners. SQLite stores bindings and claims;
  private S3 objects retain between-turn session checkpoints. QA check requests
  reuse the authoritative QA workflow and accepted report link. An ordinary QA
  conversation can reply without running checks.

Structured work orders own their configured publication and status contracts. A Slack
conversation does not automatically create a Notion task or authorize a merge.
See [Slack setup](slack-setup.md) for scopes, allowlists and thread delivery behavior,
and [QA evidence delivery](notion-qa-evidence.md) for exact-attempt report links.

## Where to change prompts and behavior

| What you want to change                                                                | Edit here                                                                                                                                                                                                            | How the change takes effect                                                                                                |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Shared software/QA instructions                                                        | [agents/shared.md](../agents/shared.md)                                                                                                                                                                              | Guidance refresh before the next invocation, including resume                                                              |
| Software instructions                                                                  | [agents/software/playbook.md](../agents/software/playbook.md)                                                                                                                                                        | Same guidance refresh                                                                                                      |
| QA instructions and test planning                                                      | [agents/qa/playbook.md](../agents/qa/playbook.md), [test-design skill](../agents/qa/skills/test-design/SKILL.md) and its references                                                                                  | Same guidance refresh; the skill is QA-specific                                                                            |
| Model, reasoning effort, MCP/plugin selection, workspace or supported invocation modes | [software config](../agents/software/config.json), [QA config](../agents/qa/config.json); schema in [agent-config.ts](../src/worker/agent-config.ts)                                                                 | Runtime release; saved conversation runtime settings remain pinned                                                         |
| Jev's initial Slack selection rules                                                    | [jev-selector.ts](../src/slack/jev-selector.ts)                                                                                                                                                                      | Coordinator release; `FACTORY_CODEX_EXECUTABLE` and `FACTORY_CODEX_MODEL` configure Jev separately from named agent models |
| Task-specific prompt construction and completion constraints                           | [structured software adapter](../src/worker/adapters/structured-software.ts), [structured QA adapter](../src/worker/adapters/structured-qa.ts), [Cloud software prompt](../src/dispatcher/codex-cloud-dispatcher.ts) | Release the affected runtime                                                                                               |
| Conversation execution, steering and QA admission                                      | [agent-turn-runner.ts](../src/worker/agent-turn-runner.ts), [thread-router.ts](../src/slack/thread-router.ts), [qa-turn-workflow.ts](../src/worker/qa-turn-workflow.ts)                                              | Runtime release                                                                                                            |
| Workflow transitions, attempt ownership and repair policy                              | [workflow](../src/workflow/workflow.ts), [QA transitions](../src/workflow/qa.ts), [workflow-store.ts](../src/persistence/workflow-store.ts), [coordinator-runner.ts](../src/coordinator/coordinator-runner.ts)       | Code/schema change and runtime release; prose alone cannot change these gates                                              |
| Local/staging QA targets                                                               | [runtime-selection.ts](../src/runtime-selection.ts), [runtime-policy.ts](../src/worker/runtime-policy.ts) and `FACTORY_QA_*` settings                                                                                | Configure the worker; policy changes require a release                                                                     |
| Developer contribution rules                                                           | [AGENTS.md](../AGENTS.md)                                                                                                                                                                                            | Applies to contributors working in this repository; agent runtime guidance lives under `agents/`                           |

The shipped configs select software `gpt-6.1-sol` and QA `gpt-6-luna`, both with high
reasoning effort. QA enables `playwright` and `agentmail`; software has no explicit
MCP/plugin enable list. Inspect the JSON when changing this: configured overrides and
runtime-installed tools are separate concerns. Adding a role using supported workspace
and invocation modes can reuse existing runners; a new completion contract needs code.
[Agent operations](../agents/README.md) documents loading and release details.

### Publishing instruction changes

With guidance S3 configured, merge Markdown changes under `agents/` to `main`.
The [Agent guidance workflow](../.github/workflows/guidance.yml) validates and replaces
one private object, `guidance/current.json`, without rebuilding the coordinator image.
It includes shared/role Markdown and global/role skill files; runtime `config.json`
files and `agents/README.md` are excluded.

Set these **GitHub repository variables** for that workflow:

- `AWS_FACTORY_GUIDANCE_PUBLISH_ROLE_ARN`
- `FACTORY_GUIDANCE_S3_BUCKET`
- `FACTORY_GUIDANCE_S3_REGION`

Set the bucket and region in **both coordinator and QA-worker runtime environments**.
The publisher needs `s3:PutObject` and readers need `s3:GetObject`, scoped to that exact
object. Software/QA refresh guidance for each invocation, including resumed sessions,
while retaining conversation history and pinned runtime settings. A configured S3
download failure blocks invocation instead of silently falling back.

Without S3 settings, guidance comes from packaged `agents/`; development can select
another directory with `FACTORY_GUIDANCE_ROOT`. Do not combine that override with S3
settings. `FACTORY_AGENT_CONFIG_ROOT` selects runtime JSON separately.
See [guidance loader](../src/worker/agent-guidance.ts) and
[publisher](../tools/publish-guidance.ts) for the exact content and validation boundaries.

## Local development

Use Node **22.21.1**, matching CI and the container image. The package manager
contract is **pnpm 11.0.0** in [package.json](../package.json). Python 3, make and a C++
compiler may be needed for the native `better-sqlite3` install. Installation enables
Lefthook through `prepare`.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
pnpm check
pnpm factory:server
```

Keep `.env` private and ignored. Review its settings before starting: the API defaults
to `127.0.0.1:3210`, execution mode to `local`, and database to `factory.sqlite`.
Starting the API alone does not configure a working software or QA agent. Local
structured workers need their workspace roots and authenticated tools, or explicitly
configured agent executables. [API startup](../src/api/main.ts) validates combinations.

In another terminal, inspect an existing task without admitting new work:

```sh
FACTORY_API_URL=http://127.0.0.1:3210 pnpm factory task show <task-id>
FACTORY_API_URL=http://127.0.0.1:3210 pnpm factory task qa-report <task-id>
```

To admit work intentionally, use `pnpm factory task add --title <title>
--description-file <path>` or `pnpm factory task add-notion <page-url>`. Task
fields are defined by the [task input schema](../src/tasks/task-input.ts). Named one-shot invocation is
`pnpm factory agent run software --message-file <path>`; conversation commands are
listed in [the CLI](../src/cli/run-cli.ts) and use private session storage.
The server loads `.env`; the CLI entry point does not, so supply CLI settings through
its process environment. Agent execution can perform external actions under the
selected invocation's permissions.

### Validation

| Command                                                         | Purpose                                          |
| --------------------------------------------------------------- | ------------------------------------------------ |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`              | Formatting, lint and TypeScript checks           |
| `pnpm test`                                                     | Existing Vitest suite                            |
| `pnpm check`                                                    | Formatting, lint, typecheck and coverage tests   |
| `pnpm exec lefthook run pre-commit`                             | Required pre-commit checks, including unit tests |
| `pnpm exec playwright install chromium`                         | Install browser for web checks                   |
| `pnpm test:e2e:api`, `pnpm test:e2e:web`, `pnpm test:e2e:smoke` | Playwright API, browser or smoke selection       |
| `pnpm report`                                                   | Open the Playwright HTML report                  |

[Playwright configuration](../playwright.config.ts) reads `QA_WEB_URL`, `QA_API_URL` and
`QA_API_HEALTH_PATH` for acceptance targets. These are distinct from factory worker
`FACTORY_QA_*` runtime selection. Some tests use local synthetic services; others
require product endpoints, Docker or explicitly enabled AWS fixtures. Inspect a
suite's prerequisites before running it against an environment. The manual
[Acceptance workflow](../.github/workflows/acceptance.yml) runs `pnpm test:e2e:smoke`
against the repository variables `QA_WEB_URL` and `QA_API_URL`.

## Infrastructure and runtime modes

Factory source supplies the image, preparation tools and deployment protocol.
It needs already provisioned hosts, storage, IAM and network access; these files do
not establish that any specific environment is installed or healthy.

| `FACTORY_EXECUTION_MODE` | Execution topology                                      | Required beyond the coordinator                                                                   |
| ------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `local` (default)        | Software and QA child processes on the coordinator host | Product workspaces, agent executables/authentication, QA runtime/browser prerequisites            |
| `codex-cloud`            | Cloud software; configured local QA dispatcher          | Cloud environment ID/base branch and supported Cloud CLI; local QA setup                          |
| `codex-cloud-ec2`        | Cloud software and one pinned reusable EC2 QA worker    | Cloud setup, EC2/SSM/KMS bootstrap, private verified HTTPS callbacks, session/evidence S3 storage |

`FACTORY_CODEX_CLOUD_BACKEND` selects `legacy` (default) or `codex-new-cloud`.
Remote Slack software conversations require `codex-new-cloud`, and remote Slack QA
requires the EC2 session worker. See [startup validation](../src/api/main.ts),
[Cloud dispatch](../src/dispatcher/codex-cloud-dispatcher.ts) and
[warm QA coordination](../src/coordinator/warm-qa-coordinator.ts).

### Required components

- **Coordinator host:** Linux x86-64 with Docker for the shipped image and a durable
  SQLite volume. [Dockerfile](../Dockerfile) packages Node, pnpm, Codex, GitHub CLI and
  agent source, runs as nonroot, and defaults the database to
  `/var/lib/factory/factory.sqlite`. Preserve the database and its journal files
  across replacement; it owns task, queue, attempt, conversation and delivery history.
- **Authentication:** provision private Codex authentication/configuration and a
  GitHub credential helper with access to approved repositories. Mount runtime
  credentials separately from the image. Supply integrations through private
  runtime configuration, not Git, command arguments, screenshots or reports.
- **Cloud software:** `FACTORY_CODEX_CLOUD_ENVIRONMENT_ID` and
  `FACTORY_CODEX_CLOUD_BASE_BRANCH` are required in Cloud modes.
  `FACTORY_CODEX_NEW_CLOUD_EXECUTABLE` can select the new backend executable.
  The Cloud environment also needs the task's authorized repository/tool access.
- **EC2 QA:** pin `FACTORY_QA_WORKER_ID`, `FACTORY_QA_INSTANCE_ID`,
  `FACTORY_QA_WORKER_REGION` and `FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN`.
  Coordinator/worker IAM must support their specific EC2, SSM, KMS and S3 roles.
  [Worker preparation](../tools/prepare-qa-worker.sh) supports Amazon Linux 2023 x86-64
  with a pre-existing nonroot user and checkout; it installs pinned tools/browser
  prerequisites. [Service installation](../tools/install-qa-worker-service.py) is a
  separate operator step. Preparation does not provide credentials or start jobs.
  [Container mode](qa-runner-container.md) instead runs the agent in a fresh
  container from the coordinator image on every boot and resets all runtime roots.
  Worker-side runtime settings include `FACTORY_REUSABLE_WORKER_ID`,
  `FACTORY_WORKER_HTTPS_ORIGIN`, `AWS_REGION`, private TLS trust, Codex/MCP setup,
  repository read access and a private artifact root.
- **Worker transport:** remote QA requires `FACTORY_WORKER_TRANSPORT=work-order`,
  `FACTORY_WORKER_URL` as a verified HTTPS origin, a distinct
  `FACTORY_WORKER_HTTPS_PORT`, and certificate/key paths. Restrict the published
  listener to the private worker network. Keep coordinator and deployment-control
  APIs on loopback; TLS verification cannot be disabled for work orders.
- **S3:** conversations use `FACTORY_AGENT_SESSION_BUCKET`/`REGION`; remote QA uses
  `FACTORY_QA_EVIDENCE_MODE=s3` and `FACTORY_QA_EVIDENCE_BUCKET`/`REGION`.
  Guidance uses its separately scoped current object. Keep sessions and diagnostics
  private. Public report downloads are a separate, explicitly approved gate described
  in [NOTION_QA_EVIDENCE.md](notion-qa-evidence.md); a generated URL does not prove
  anonymous access works.
- **Notion (optional):** set `NOTION_ACCESS_TOKEN` and `NOTION_TASKS_DATA_SOURCE_ID`
  together, with shared task-page access and the required capabilities. Polling
  defaults to 30 seconds via `FACTORY_NOTION_POLL_INTERVAL_MS`. Initial startup
  establishes a watermark rather than indiscriminately replaying historical tasks.
- **Slack (optional):** `FACTORY_SLACK_ENABLED=1` requires bot/app tokens, explicit
  approved workspace IDs and session S3 settings. Use Socket Mode with outbound
  connectivity; no public Slack webhook listener is required. Jev uses authenticated
  Codex on the coordinator. Follow [SLACK_SETUP.md](slack-setup.md) for exact scopes
  and channel admission.
- **QA product targets:** select `FACTORY_QA_CLIENT_TARGET` and
  `FACTORY_QA_BACKEND_TARGET` (`local`/`staging`). A local backend requires a local
  client; staging URLs must be configured together. Local ports default to client
  3001/API 3000. Use the supplied private credential bridge for authenticated checks;
  `PLAYWRIGHT_MCP_SECRETS_FILE` supplies a private file path, never secret values in
  prompts. Product-specific setup remains in each product repository.
  [Private QA repository envs](qa-server-env.md) documents the optional root-only
  S3 snapshots, fixed client profiles and private startup helper. With
  `--qa-app-runtime` installed on an idle worker, Factory prepares pgvector
  PostgreSQL and Redis for local-backend QA; the agent chooses migrations,
  seeds, builds and app commands. The same document explains the shared-role
  isolation limit and the separate deployment step.
  [Read-only deployment metadata](qa-deployments.md) describes the optional
  `--qa-deployments` tools, private provider configuration and automatic staging
  source checks. Missing or changing required source blocks candidate signoff.
- **Control panel (optional):** the operator console in [client/](../client/README.md) ships in
  the coordinator image and runs on the coordinator host (for example `https://factory.example.com`)
  behind Caddy when `/etc/factory/control-panel.env` exists (installed from the
  `coordinator/control-panel.env` credential object). The coordinator needs the matching
  `FACTORY_CONTROL_PLANE_TOKEN` in its runtime env; its authenticated control-plane API listens
  on loopback port 3213 only. See [control panel deployment](control-panel.md) for the
  container layout, env keys, DNS/security-group prerequisites and verification.

[.env.example](../.env.example) lists common settings. The complete validation lives in
[API startup](../src/api/main.ts), [configuration values](../src/config-values.ts),
[Slack config](../src/slack/config.ts) and [QA runtime policy](../src/worker/runtime-policy.ts).
Host preparation is in [prepare_coordinator_host.py](../tools/prepare_coordinator_host.py);
inspect these tools before an approved installation rather than treating a README
command as authorization to alter infrastructure.

## Releases and operational boundaries

The [Coordinator image workflow](../.github/workflows/coordinator-image.yml) checks code
and container boundaries and publishes a Linux amd64 image from `main` to ECR.
Its publisher uses the repository variable `AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN` and is
skipped when that variable is not set. Publication can finish
independently of validation: select an immutable image digest only after the required
checks pass. The workflow does not automatically deploy it. A `main` push whose file tree
is identical to one a successful PR run already validated reuses that result: `container`
passes and links the PR run instead of repeating the suites. Any other push, including
a direct push or a merge of an out-of-date branch, runs full validation.

Follow [release preparation](release-preparation.md) before opening a maintenance
window. It covers verified single-platform publication, S3 image transfer for workers
without ECR access, and native validation with the prepared Chromium environment.
Do not manually drain Factory to build, publish or diagnose validation prerequisites;
the host deployment protocol performs image/database preflight before its own drain.

For an approved runtime release, first preview the existing deployment protocol:

```sh
pnpm factory deploy coordinator --instance-id "$INSTANCE_ID" --region "$REGION" \
  --image "$IMAGE" --replace --plan
```

`IMAGE` must identify an immutable `repository@sha256:...` digest. `--replace` refuses
an image whose migration inventory differs from the running one. For an image that only
adds migrations, use `--migrate` instead: after drain it checks there is no active lease,
stops the coordinator, takes a private offline SQLite backup under
`/etc/factory/deployment/migration-backup-*`, applies the new migrations offline, and
starts the candidate. Any failure before the resume attempt restores the backup and the
previous image. It refuses anything that is not a strict forward extension. First installation
uses `--first-install` instead of `--replace`. A replacement host with the retained
database uses `--restore-host`: it requires existing SQLite data, no installed
service or selected image, and a successful read-only database compatibility check
before installing the service or admitting work. `--first-install` still refuses
an existing database. Preview restoration with the same command and `--restore-host --plan`.
Execute only under the operator's
approved deployment procedure; [deploy CLI](../src/cli/deploy-cli.ts) and
[host protocol](../src/deployment/deploy-host.sh) implement drain, preflight, replacement
and recovery. Native QA source is updated separately while idle with no active lease.
`FACTORY_QA_WORKER_IDLE_TIMEOUT_MS` controls reusable-worker idle shutdown (default
120 seconds).

SQLite claims, leases and checkpoint versions prevent concurrent ownership. A lost
callback, interrupted turn or uncertain external write requires reconciliation;
restarting is not proof that replay is safe. Use the inspection/recovery paths in
[conversation CLI](../src/cli/conversation-cli.ts) and [operator recovery](../src/recovery/operator-cli.ts)
with exact identity/version pins, rather than manually deleting rows or checkpoints.
The deployment drain stops new dispatch/turn claims while reconciliation and accepted
evidence delivery continue.
