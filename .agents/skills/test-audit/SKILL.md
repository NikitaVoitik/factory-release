---
name: test-audit
description: "Use when writing, changing, reviewing, or sweeping tests in the software factory. Gate new tests for behavioral value and audit low-value, implementation-coupled, duplicative tests and test-only production seams."
---

# Test Audit

Three modes, one value bar: authoring gates every new or changed test; audit
examines existing tests and test-only production seams; campaign examines an
entire approved subsystem. Keep changes small and reviewable. Continue broad
audits as separate, owner-approved slices; optimize for confidence, not deletion
count. Read root and scoped `AGENTS.md` before working in a repository.

## Authoring gate

Before adding or changing a test, answer these questions. If an answer is
missing, do not add the test yet:

1. What observable behavior, invariant, or independent contract does it protect?
2. What credible regression would make it fail?
3. Why does existing coverage not already catch that failure? Give each
   contract one primary test owner at its strongest boundary. A second layer
   needs a distinct risk (for example, transport or process lifecycle).
   Extend a table-driven case or fixture rather than cloning a scenario.
4. Does it need an export, flag, wrapper, global, or injection hook that no
   production caller uses? If so, test at the real boundary instead.

Prefer E2E tests for complex features. At the end of each E2E test, produce a
verifiable, repeatable artifact (for example, a Playwright attachment) while
cleaning up data it creates. Do not commit credentials, browser storage, user
response bodies, or `.env` as evidence. If isolation is necessary, FIRST write
all the ways the system could fail and the tests for them, THEN write the
code. NEVER write unit tests after writing the code they test.

Check every proposed test against the [junk patterns](#junk-patterns). A match
fails unless the [retention bar](#retention-bar) identifies a contract it
independently guards. If behavior-preserving refactoring breaks the test,
rewrite it at the owner boundary. For a confirmed escaped defect, write the
smallest deterministic regression: show that it fails on pre-fix code for the
intended reason and passes after the fix. One owner-boundary regression covers
the bug; do not replay it at every layer.

## Junk patterns

Use this checklist when authoring and auditing:

- assertion-free coverage probes; self-comparisons and identity copiers;
- copied fixtures, inventories, manifests, or export lists;
- exact source, import, or string greps that track implementation rather than
  a user-facing contract;
- private predicate or call-shape tests duplicated at real boundaries;
- duplicate invocations of the same contract and provider-local replays of
  shared helpers;
- tests that only preserve test-only exports, globals, or wrappers, and dead
  production code whose only callers are tests;
- expected values produced by the helper or renderer under test;
- mocks that implement the asserted behavior, or the same mock standing in
  for materially different APIs;
- fixtures supplying a receipt, admission, or callback order that the owner
  should produce, or persistence asserted against a store the path never writes;
- capability tests that restate flags without exercising delivery or
  acknowledgement;
- negative controls that pass because a different guard denies the request
  or because the production path never reaches the rejection;
- names or fixtures promising more than the input and assertion exercise.

## Value and retention bar

Tests earn their maintenance cost by protecting observable behavior, a
credible regression, or an independent contract. Do not delete a test merely
because it is static, slow, or resembles implementation. Retain independent
guards for public APIs, protocols, configuration, migrations, storage,
security, platform behavior, defaults, prompt bytes, generated cross-language
contracts, packages, releases, or architecture. Keep ordering assertions
when order is observable. Source inspection can be the cheapest independent
guard if it fails on a changed user-facing key, byte, or path but survives an
identifier-only refactor. A baseline failure may be a product bug: reproduce
and fix the owner rather than deleting the test.

This repository's `pnpm check` includes Vitest coverage thresholds. Do not
retain a junk test solely to satisfy a metric, or lower thresholds as a
shortcut; identify meaningful missing coverage and propose any gate change
separately for approval.

## Discovery and candidate evidence

Keep discovery read-only and present evidence before editing. For a broad
request, inspect independent areas in parallel where useful: `src/` and its
co-located `*.test.ts`, Playwright `tests/api/` and `tests/web/`, and
cross-cutting test helpers and tooling. Product repositories own their own
unit and integration tests; inspect and edit another checkout only when it is
attached or the owner explicitly authorizes direct edits. Outside campaign
mode, prefer a few high-confidence candidates over a speculative inventory.

Before judging a candidate, read its complete test and production owner,
entry point, callers, callees, sibling implementations, overlapping tests,
relevant history, and the gate that runs it. Inspect dependency source or
types when claiming dependency-backed behavior. Record *all* of:

- exact test name and location;
- the failure it can actually detect;
- non-test callers of the covered production or support seam;
- stronger remaining owner-boundary proof, or why none is needed;
- relevant history and why the test or seam exists;
- production or test-support deletion unlocked;
- risk and the focused validation command.

Missing evidence means a candidate is not ready for deletion.

## Campaign mode

An entire subsystem sweep is substantial: propose its boundaries and
validation plan, then wait for explicit approval. Include every test file
owned by the chosen `src/` area or Playwright project, not just easy
deletions. Inventory contracts, ownership, test-only seams, and CI routing;
apply the same candidate evidence and retention bar to each proposed
removal. Make one coherent owner-boundary batch at a time. Defer uncertain
candidates rather than padding a deletion count.

## Edit and validation

Do not edit source or tests while a test runner is running in the checkout.
Delete obsolete test-only exports, globals, wrappers, and dead paths rather
than preserving aliases. Move retained regressions to canonical owners and
consolidate repeated assertions without weakening the contract. Prefer
net-negative production LOC; do not add replacements that merely restate
implementation.

Use commands that exist in this repository, selecting only relevant checks:

1. Run focused unit tests with `pnpm exec vitest run src/path/to/file.test.ts`
   and affected sibling tests. Run focused E2E tests with
   `pnpm exec playwright test tests/api/file.spec.ts --project=api` or
   `pnpm exec playwright test tests/web/file.spec.ts --project=web-chromium`;
   configure reachable QA endpoints first. Do not hide flakiness with
   sleeps, retries, or broad allowlists.
2. When removing source-grep tests, run the executable behavior or a
   supported dry-run that owns the contract instead.
3. Run `pnpm exec prettier --check <changed-paths>` and `git diff --check`;
   format changed files if necessary. Run `pnpm check` for the repository's
   format, lint, typecheck, and coverage gate. Run relevant E2E projects or
   `pnpm test:e2e:smoke` when configured and reachable; this is separate from
   `pnpm check`. State what could not run.
4. Inspect `git diff --numstat` and report production/tooling separately
   from tests and test support. Review the final diff for regressions and
   secrets; do not assume an unavailable review tool or script exists.

Commit, push, open a PR, or land only when authorized. The factory's merge
button belongs to humans; do not assume a repository-specific PR helper.

## Handoff

Report root cause and low-value categories removed; production owner
simplifications; retained false positives and why they remain; focused and
full proof actually run; production versus test LOC; PR/merge state; and
named follow-ups. For authoring-only work, report the protected contract,
the pre-fix failure evidence when applicable, and the E2E artifact.
