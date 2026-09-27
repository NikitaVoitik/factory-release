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

The local Codex child uses `exec --ephemeral --sandbox workspace-write` with a minimal environment,
a private `HOME`/temporary directory, and the operator's `CODEX_HOME` for installed tools and
authentication. An operator may explicitly pass additional environment variable **names** through
`FACTORY_AGENT_ALLOW_ENV=NAME_1,NAME_2`; Notion variables are disallowed. Never put values or
credentials in agent configs. The Codex sandbox and this environment policy do **not** prevent
reads of arbitrary host files; deploy a stronger OS/container boundary when host-secret read
isolation is required. Keep `.factory-runs/` private and out of version control.

Adding a file is enough for another named assistant **when** it uses these supported workspace,
invocation, and completion adapters; it does not register a new event source. Slack/Jev routing,
thread/session persistence, custom triggers, and Slack QA report links are not implemented.
