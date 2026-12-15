# Software and QA factory

Rules for people and coding agents who change this repository. It coordinates agent-driven
software implementation and cross-repository QA.
Product unit and integration tests remain next to product code.

## Working agreement

- Build this factory hand in hand with the owner, in small, reviewable increments.
- Do not begin a substantial implementation merely because the overall plan is understood. Propose
  the next bounded slice, explain the consequential choices, and wait for explicit approval.
- Treat changes spanning multiple subsystems, new dependencies, database schemas, infrastructure,
  external integrations, or irreversible side effects as substantial.
- Implement only the approved slice. Do not continue into an adjacent phase or add speculative
  foundations for later work unless the owner approves them.
- At the end of each slice, summarize what changed, how it was verified, and what decision or slice
  should come next so the owner remains aware of the system as it develops.
- If scope is ambiguous, default to investigation and a proposal rather than implementation.

## Rules

- Keep merge gates deterministic. Agent judgment may discover or investigate a defect, but it must
  not be the only reason a required CI check passes or fails.
- Prefer user-visible roles, labels, and API contracts over CSS selectors or implementation details.
- Never commit credentials, browser storage state, response bodies containing user data, or `.env`.
- Before publishing runtime images, validating a native worker, or deploying Factory, read and
  follow [release preparation](docs/release-preparation.md). Complete preparation before maintenance.
- NEVER write unit tests after writing the code they test.
- Highly prefer E2E tests as the sole testing mechanism for complex features. Use them to verify
  the feature works, and produce a verifiable, repeatable artifact at the end of each E2E test.
- If a system must be tested in isolation, FIRST write all the ways it could fail, THEN write the code.
- Use [the test-audit skill](.agents/skills/test-audit/SKILL.md) when writing, changing, reviewing,
  or sweeping tests.
- Tests must isolate the data they create and clean it up. A test may not depend on execution order.
- Every confirmed escaped defect should become the smallest useful deterministic regression test in
  the product repository or this repository.
- Do not hide flaky behavior with retries, sleeps, or broad error allowlists. Fix the synchronization
  boundary or quarantine the scenario with an owner and tracking issue.

## Commands

```bash
pnpm install
pnpm format
pnpm format:check
pnpm lint
pnpm lint:fix
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm test:mutation
pnpm exec playwright install chromium
cp .env.example .env
pnpm test:e2e:smoke
pnpm check
```
