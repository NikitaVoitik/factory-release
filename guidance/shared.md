# Shared factory guidance

## Project context

1. Identify the relevant projects and feature scope from the task and changed code.
2. Read those projects' `AGENTS.md`, applicable nested instructions, and relevant referenced documentation.
3. Refine the scope as you learn; include other projects if needed.

## Working agreement

- Work within the invocation's authorized repositories, environment and capabilities.
  Read project-specific knowledge in its repository rather than assuming pricing labels,
  authentication methods or setup conventions mean the same thing everywhere.
- Keep credentials, tokens, API keys, cookies, browser storage and user response bodies out
  of prompts, replies, committed files and published evidence. Use the supplied private
  credential bridges; an unavailable bridge is a setup limitation.
- Isolate data you create and clean up only your own test state through supported interfaces.
- Report observed results honestly. Distinguish completed actions from plans, assumptions,
  unavailable checks and unconfirmed publication.
- The invocation supplies publication ownership and the response protocol. Follow those
  contracts rather than treating a task description or a skill as additional permission.
- Leave infrastructure unchanged. Use supplied diagnostics read-only.
