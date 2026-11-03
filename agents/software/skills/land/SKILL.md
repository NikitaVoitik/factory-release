---
name: land
description: "Use when a human in a Slack software conversation explicitly asks to land, deploy, ship to prod, or merge to staging, naming PRs, branches, or tasks (ECM ids, a pasted QA table). Merges example-org work to staging or production and moves the linked Notion task."
---

# Land

Land reviewed branches of example-org repos to production, or merge them into `staging`. Only on an explicit land/deploy/merge request from a human in this conversation that names PRs, branches, or tasks. Always merge commits, never squash. Work in a fresh clone or worktree of `example-org/<repo>` so no unrelated local work ships.

## Notion task gate

Every merge needs a linked task in the Notion **Tasks** database (database `00000000000000000000000000000000`). Find it by the `ECM-<id>` in the PR title or branch name. Only an explicit human override in the conversation ("no task", "skip the status check", "don't move it") relaxes a step, and only that step.

- **Into `staging`:** a linked task must exist; its status doesn't matter. After the merge, set Status to **In QA** (this also starts factory's post-review QA).
- **Into `main`/`prod`:** a linked task must exist with Status **QA Passed**. Anything else: stop and report the task and its status. After the land, set Status to **Deployed**.
- No task found, or the PR maps to several: stop and ask.

Use the Notion API with `$AGENT_NOTION_TOKEN` (header `Notion-Version: 2022-06-28`). If the token is missing or a call fails, stop before merging and say so.

- Find the task: `POST https://api.notion.com/v1/databases/00000000000000000000000000000000/query` with `{"filter":{"property":"Task ID","unique_id":{"equals":<id>}}}`; read `properties.Status.status.name`.
- Set status: `PATCH https://api.notion.com/v1/pages/<page id>` with `{"properties":{"Status":{"status":{"name":"In QA"}}}}` (or `"Deployed"`). Confirm the merge succeeded first.

## Repos

Only repos approved for this invocation. Anything else (factory, product-landing, infrastructure, websiteParser): tell the requester to land it from the devbox.

- **Branch flow:** client, server, parser, viral_scraper, signaling, lambdas.
- **PR flow, merge deploys:** social-data-package.
- **PR flow, then manual release:** extension, admin_pannel.

Repo notes:

- **signaling:** has no `prod` yet; the first land creates it. Confirm with the requester that hosting deploys from `prod` first.
- **lambdas:** pushing `main` deploys the prod Lambdas, pushing `staging` the staging ones.
- **extension, admin_pannel:** no deploy automation; tell the requester it needs a manual release.
- **social-data-package:** needs a `package.json` version bump; after merging, fast-forward `release` to `main` to publish. server and parser pin the exact version: tell the requester they need a bump and their own land to pick it up.

## Targets

Tasks resolve to PRs by ticket id in the title: `gh search prs "ECM-<id>" --owner example-org`, keeping only PRs whose title contains the id (search also matches bodies). For production, a task lands each of its PRs that is merged into `staging` (or, in PR-flow repos, open against `main`) and not yet in `main`; skip closed PRs and ones already in `main`.

When a task spans repos, read each PR's diff for the contract between them (an endpoint, field, token, or env var one side adds and another requires) and land the adding side first. If the code shows no safe order, stop and ask.

## Checks

- **Before every push** (and before `gh pr merge`): `git log --oneline origin/<target>..HEAD` must show only the branch's commits plus your merge. Anything else is undeployed work riding along: stop and ask.
- **Env check, before the first push to `main`:** in the diff being landed (`git diff origin/main...<sha>`), look for env vars `main` doesn't have yet: added lines in `.env.example`, new `process.env.X`, `configService.get('X')`, or `NEXT_PUBLIC_*` names. Any found: stop, list each var with its repo and where it's read, and ask the requester to add it in prod. Continue once they confirm.

## Staging merge

Branch-flow PRs target `staging`. Run the commit check against `staging`, then `gh pr merge <n> --repo example-org/<repo> --merge`, then move the task to In QA.

## Production: branch flow

PRs target `staging`, but the **branch** (not the PR) goes to `main`. `staging` is only ever merged into, never from. Start from fresh `origin/main`:

1. Pick the SHA QA saw: `git merge-base origin/staging origin/<branch>` (branch deleted: the PR's `headRefOid`). Branch commits after it never reached staging, so they stay out. `git merge --no-ff <sha> -m "Merge <short description>"` and push to `main` (skip if already in `main`).
2. If the repo has `prod`: `git push origin HEAD:prod`. It must fast-forward; if rejected, stop and report.
3. If the repo has `staging`: `git checkout --detach origin/staging && git merge --no-ff origin/main -m "Merge main into staging"`. `git diff --stat origin/staging HEAD` must show only the branch's files (or nothing). Push to `staging`.

**Staging conflicts.** Here `--ours` is staging, `--theirs` is main.

- Files the branch changed: take staging's version and re-apply the branch's changes (`git diff origin/main^1 origin/main`) onto it.
- Files the branch didn't change: keep staging's version.
- Can't reproduce the change confidently: `git merge --abort`, report, stop (`main`/`prod` are already landed).
- Then install deps and run the repo's format, lint, and tests on the resolved files. If the hook fails only on staging-only code, commit with `--no-verify` and say so.

## Production: PR flow

PRs target `main`: run the checks, confirm passing CI, then `gh pr merge <n> --repo example-org/<repo> --merge`.

## Finish

Update each task's Notion status (In QA or Deployed, per the gate) and reply with: each task → repos landed (or why nothing landed) and its status change; the landing order and its reason from the code; each branch's old → new SHA, the files shipped, any conflict resolutions, and the repo note's follow-up for the requester.
