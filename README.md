# Factory

Factory takes a ticket from a Notion board and has a Codex agent implement it and open a
pull request. A second agent then tests the result in a browser with Playwright. If QA
fails, the ticket goes back for repair with the QA report attached. A human reviews and
merges the pull request.

I wrote it alone for a startup, where it ran in production in October and November 2026.

> **Production use.** At that startup, over five weeks from 1 Oct 2026, 30 of the 56 merged
> backend PRs had only factory-agent commits. A human reviewed and merged every one.

That figure comes from the company's private repositories. It cannot be reproduced from
this one.

The hard part of such a system is not calling a model. It is deciding when to believe one.
Most of this code is about that: what counts as done, who is allowed to say so, and what
happens when a process dies halfway.

## How a ticket moves

```mermaid
flowchart TD
    ticket["Ticket on the Notion board"] --> coord["Coordinator<br/>state machine stored in SQLite"]
    coord -->|"software attempt"| sw["Software agent (Codex)<br/>edits a checkout"]
    sw --> pub["Publisher (factory code)<br/>commits, pushes, opens the PR,<br/>checks the PR head is the pushed commit"]
    pub -->|"ticket set to Prepped"| coord
    coord -->|"QA attempt"| qa["QA agent (Codex + Playwright)<br/>checks out the PR head and tests it"]
    qa -.->|"checks it could not finish"| rev["Reviewer (a different model)<br/>accepts or challenges each one"]
    rev -.-> qa
    qa --> pack["Evidence package (factory code)<br/>verdict computed from the recorded checks,<br/>every file listed with its SHA-256"]
    pack --> ver["Coordinator<br/>re-reads the package from S3,<br/>compares digests and verdict"]
    ver -->|"failed: repair attempt gets the QA report"| coord
    ver -->|"passed: ticket set to In review"| human["Human reviews and merges"]
```

Who checks whom:

| Claim                            | Made by                  | Checked by                                                                                                  |
| -------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| "The implementation is finished" | Software agent           | The publisher. A result counts only with a pushed commit and an open PR whose head is that commit.          |
| "This check passed or failed"    | QA agent, check by check | Factory code computes the verdict from the check journal. Any failed check fails the run.                   |
| "I could not verify this"        | QA agent                 | A reviewer on a different model, read-only. QA gets one more turn for the routes the reviewer names.        |
| "QA passed"                      | QA worker                | The coordinator. It re-reads the evidence from S3 and accepts the result only if digests and verdict match. |
| "This can be merged"             | Nobody in the factory    | A human.                                                                                                    |

## What it guarantees

Each point links to the code and to the tests that hold it in place.

**An agent cannot approve its own work.**

- Every attempt gets its own credential. The coordinator stores only its SHA-256 and accepts
  a result only on the route for that attempt and that kind of work. A software attempt's
  credential is refused on the QA route.
  Code: [coordinator-server.ts](src/api/coordinator-server.ts),
  [attempt-credential.ts](src/attempt-credential.ts).
  Tests: [coordinator-server.test.ts](src/api/coordinator-server.test.ts).
- The software agent does not publish. Factory code commits, pushes, opens the pull request
  and then asks GitHub whether the PR head equals the commit it pushed.
  On the Codex Cloud path the agent opens the pull request itself, and the dispatcher
  reads it back from GitHub: a repair counts only if the PR head changed and descends from
  the head it started from.
  Code: [software-publisher.ts](src/worker/software-publisher.ts),
  [software-pull-request.ts](src/worker/software-pull-request.ts),
  [codex-cloud-github.ts](src/dispatcher/codex-cloud-github.ts).
  Tests: [software-publisher.test.ts](src/worker/software-publisher.test.ts),
  [codex-cloud-repair.integration.test.ts](src/dispatcher/codex-cloud-repair.integration.test.ts).
- The QA verdict is computed, not stated. The agent records checks; the report code derives
  the outcome. A run with a failed check fails. A run with no passed check is blocked.
  Code: [qa-report.ts](src/worker/qa-report.ts).
  Tests: [qa-report.test.ts](src/worker/qa-report.test.ts).
- QA records the commit it tested. Factory reads `git rev-parse HEAD` in each repository QA
  prepared and blocks the run if one is missing. The commits are part of the verified
  evidence.
  Code: [structured-qa.ts](src/worker/adapters/structured-qa.ts).
- Evidence is hashed and re-read. The worker lists every file with its SHA-256 in a
  manifest and uploads the package to S3. The coordinator reads every object back, checks
  each digest, and checks that the stored report says what the callback says. If S3 cannot
  be read, the attempt stays open; nothing is assumed.
  Code: [qa-s3-evidence.ts](src/worker/qa-s3-evidence.ts),
  [qa-evidence-verifier.ts](src/worker/qa-evidence-verifier.ts).
  Tests: [qa-s3-evidence.test.ts](src/worker/qa-s3-evidence.test.ts),
  [qa-remote-evidence.spec.ts](tests/api/qa-remote-evidence.spec.ts).
- Checks that QA gave up on are reviewed by a different model. The reviewer runs
  read-only, with no browser. It reviews blocked checks, not every verdict.
  Code: [qa-review.ts](src/worker/qa-review.ts).

**The QA agent runs in a sandbox.** Each boot of the QA worker starts a fresh container:
non-root, all capabilities dropped, no new privileges, a custom seccomp profile, and every
runtime directory emptied first.
Code: [run-qa-worker.py](tools/run-qa-worker.py),
[qa-runner-seccomp.json](tools/qa-runner-seccomp.json).
Tests: [test_qa_runner_container.py](tools/test_qa_runner_container.py),
[qa-runner-container.spec.ts](tests/api/qa-runner-container.spec.ts).
Design and limits: [docs/qa-runner-container.md](docs/qa-runner-container.md). That
document notes the container mode was tested in CI and had not yet been run on the
production worker. The older native mode stayed in place there.

**State survives a crash.** Tasks, queue claims, attempts and results live in SQLite. Every
transition is checked by a pure state machine and written in a transaction with the task
version it expects. A result delivered twice is recognised and not applied twice. Status
updates to Notion go through an outbox table.
Code: [src/workflow/](src/workflow), [workflow-store.ts](src/persistence/workflow-store.ts),
[migrations](src/persistence/migrations).
Tests: [task.test.ts](src/workflow/task.test.ts),
[workflow-store.test.ts](src/persistence/workflow-store.test.ts),
[coordinator-runner.test.ts](src/coordinator/coordinator-runner.test.ts).

**A deploy with a database migration can be undone.** The deploy script waits for running
work to drain, stops the coordinator, takes a backup, runs the migration offline, and
restores the backup and the previous image if any step fails.
Code: [deploy-host.sh](src/deployment/deploy-host.sh),
[forward-migration.ts](src/deployment/forward-migration.ts).
Tests: [coordinator-migration-deploy.spec.ts](tests/api/coordinator-migration-deploy.spec.ts)
(needs Docker).

## Run the demo

The demo needs no Notion, Slack, AWS or model account. It needs Node 22.12 or later, pnpm
and git.

```sh
pnpm install
pnpm demo
```

It drives one ticket through the real coordinator: implementation, a QA run that fails, a
repair, and a QA run that passes. It also tries three results the coordinator must refuse.
It takes a few seconds.

What is real and what is not:

- **Real:** the SQLite store and migrations, the state machine, the dispatcher, the
  coordinator HTTP API, per-attempt credentials, the publisher, verdict computation,
  evidence packaging, the S3 upload and the evidence verifier.
- **Local stand-ins:** the Notion board (an object in memory), GitHub (a bare Git
  repository on disk and scripted `gh` replies) and S3 (an in-memory HTTP server).
- **Stubbed:** both Codex agents. No model is called. The software agent applies scripted
  edits. The QA agent runs three scripted checks by executing the code at the commit under
  test. The output marks every stubbed line.

A recorded run is in [docs/demo-transcript.txt](docs/demo-transcript.txt). The script is
[tools/demo.ts](tools/demo.ts).

The demo does not cover the browser QA session, the reviewer model, the sandbox container,
Slack, EC2 workers or deploys. Those are covered by the tests below.

## Run the tests

```sh
pnpm install
pnpm test          # unit and integration tests (Vitest)
pnpm typecheck
pnpm lint
```

The suite expects the usual `umask 022`. Under `umask 002` some tests in
`qa-session-executor.integration.test.ts` fail, because the code under test refuses
group-writable configuration files.

Python tests for the host tools: `python3 -m unittest discover -s tools -p 'test_*.py'`.
Some need root or Docker and skip without them.

Playwright API tests: `pnpm exec playwright install chromium`, then `pnpm test:e2e:api`.
Many of these start Docker containers. CI runs them in
[coordinator-image.yml](.github/workflows/coordinator-image.yml).

## Numbers

Measured on this repository at the commit that added this README.

| What                                     | Value        | How to reproduce                                                                                  |
| ---------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| TypeScript in `src/`, tests excluded     | 34,663 lines | `git ls-files 'src/*.ts' \| grep -v '\.test\.ts$' \| xargs cat \| wc -l`                          |
| TypeScript tests in `src/`               | 33,219 lines | `git ls-files 'src/*.test.ts' \| xargs cat \| wc -l`                                              |
| Vitest tests, coordinator and workers    | 1,079        | `pnpm test` (1,076 pass, 3 are opt-in and skip)                                                   |
| Vitest tests, control panel              | 24           | `pnpm --filter factory-client build && pnpm --filter factory-client test`                         |
| Python test functions for the host tools | 166          | `git ls-files '*.py' \| xargs grep -c 'def test_'`                                                |
| Playwright API tests                     | 75           | `pnpm exec playwright test --project=api --list`                                                  |
| Playwright browser tests, control panel  | 10           | `pnpm --filter factory-client exec playwright test --list` (each runs in two screen sizes)        |
| SQL migrations                           | 33           | `ls src/persistence/migrations/*.sql \| wc -l`                                                    |
| Mutation score, 18 core files            | 78.3%        | `pnpm test:mutation` (files listed in [stryker.config.mjs](stryker.config.mjs); about 80 minutes) |

Line counts include blank lines and comments.

The mutation score is the share of Stryker-generated code changes in those 18 files that
made at least one test fail or time out: 3,181 of 4,063. Of the rest, 633 survived and 249
were in code no test runs. It was measured on the tree of commit `fdb2c88`, before
identifiers were renamed to placeholders, which changed names and strings only.

## Where things are

- [src/workflow](src/workflow), [src/persistence](src/persistence): state machine and store.
- [src/coordinator](src/coordinator), [src/dispatcher](src/dispatcher), [src/api](src/api):
  the loop, attempt dispatch (local, Codex Cloud, EC2) and the HTTP API.
- [src/worker](src/worker): software and QA workers, evidence, reviewer.
- [src/notion](src/notion), [src/slack](src/slack): the board and chat integrations.
- [src/deployment](src/deployment), [tools](tools): deploy scripts and host tools.
- [client](client): the control panel (Next.js).
- [agents](agents): the instructions the agents ran with in production.
- [docs](docs): [operations guide](docs/operations.md),
  [configuration](docs/configuration.md) and design notes.

## Status

Built for a startup and run in production there in October and November 2026. Published
with the company's permission. It is not maintained as a product.

Company-specific names are replaced by placeholders: `example-org` for the GitHub
organization, `example.com` for hosts, and `product` where the company's name was part of
an identifier. The values that matter at run time are settings; see
[docs/configuration.md](docs/configuration.md).

## License

[MIT](LICENSE).
