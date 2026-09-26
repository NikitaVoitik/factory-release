# Agent launch configurations

Each named agent uses `<name>.json` from this directory. The factory reads and validates the
file when a new Codex worker invocation starts; changes do not affect an invocation already
running. Set `FACTORY_AGENT_CONFIG_ROOT` to use a different shared directory.

- `instructions`: the agent's shared role guidance, prepended to the prompt for each invocation.
  Task details, structured QA evidence/verdict rules, and result handling belong to the invocation,
  not this field.
- `codex.executable`: Codex CLI executable.
- `codex.model`, `codex.reasoningEffort`: set to `null` to use Codex defaults.
- `codex.mcps.enabled`, `codex.mcps.disabled`: names of servers already configured in the
  local Codex installation. These values select servers; they do not define or authenticate
  them.

Do not put credentials in these files. Workspace locations, runtime selection, task input,
and the structured QA result path remain the responsibility of the factory worker invocation.
Adding a config file alone does not register a new trigger or result handler.
