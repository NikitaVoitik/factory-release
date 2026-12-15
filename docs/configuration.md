# Configuration

Factory was built for one company. Values that named its GitHub organization, email
domain, reviewers, buckets and hosts are settings in this repository. Their defaults are
placeholders, so a fresh checkout talks to nothing real.

The full list of runtime variables, with comments, is in [.env.example](../.env.example).
This page covers the settings that name an organization.

## Organization settings

Read by [src/organization-settings.ts](../src/organization-settings.ts) on the coordinator
and workers, and by [client/src/server/organization.ts](../client/src/server/organization.ts)
in the control panel.

| Variable                        | Default              | What it controls                                                                                                                                                    |
| ------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FACTORY_GITHUB_ORGANIZATION`   | `example-org`        | The GitHub organization that owns every product repository. Pull request URLs, clone URLs and GitHub App tokens are accepted only for this organization.            |
| `FACTORY_OPERATOR_EMAIL_DOMAIN` | `example.com`        | The Google Workspace domain an operator must sign in with before the control panel accepts an action.                                                               |
| `FACTORY_QA_REPAIR_REVIEWERS`   | `*=example-reviewer` | Who is asked to review a Codex Cloud repair pull request. Comma-separated `repository=login` pairs. `*` names the reviewer for repositories without their own pair. |

Set the same values in each place that runs Factory code:

- the coordinator's runtime file (`/etc/factory/runtime.env` on the host described in
  [release preparation](release-preparation.md)),
- the control panel's environment (see [control panel](control-panel.md)),
- the QA worker's environment. [tools/run-qa-worker.py](../tools/run-qa-worker.py) passes
  `FACTORY_GITHUB_ORGANIZATION` into the runner container.

## Product repositories

The list of repositories Factory may change is compiled in, in
[src/tasks/repositories.ts](../src/tasks/repositories.ts). The same names appear in SQL
`CHECK` constraints in [src/persistence/migrations](../src/persistence/migrations). The
names are those of the repositories Factory worked on (`client`, `server`, `parser` and
others). To use Factory for another product, edit that list and add a migration that updates
the constraints. This is not a runtime setting.

Names with `product` in them are placeholders for the company's name: classes such as
`ProductSoftwareWorkspace`, the `product-software` and `product-qa` workspace kinds, the
`product-landing` repository, host paths such as `/opt/product-factory-qa` and variables
such as `PRODUCT_STAGING_QA_EMAIL`. They do not point at any live system.

## Storage, hosts and credentials

| Variable                                             | Default                      | What it is                                                   |
| ---------------------------------------------------- | ---------------------------- | ------------------------------------------------------------ |
| `FACTORY_AGENT_SESSION_BUCKET`                       | empty                        | S3 bucket for conversation session files.                    |
| `FACTORY_QA_EVIDENCE_BUCKET`                         | empty                        | S3 bucket for QA evidence packages.                          |
| `QA_WEB_URL`, `QA_API_URL`                           | `http://localhost:3001/3000` | The product deployment QA tests against.                     |
| `NOTION_ACCESS_TOKEN`, `NOTION_TASKS_DATA_SOURCE_ID` | empty                        | The Notion integration and tasks database.                   |
| `AWS_REGION` and related                             | `us-east-2` in examples      | The region the documentation examples use. Any region works. |

Documentation examples use `123456789012` for the AWS account, `example.com` hosts and
all-zero identifiers. Replace them with your own.

## GitHub Actions

The workflows run on GitHub-hosted runners and need no secrets for their checks. Steps that
publish to AWS are skipped unless these repository variables are set:

| Variable                                                   | Used by                                                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN`                       | [coordinator-image.yml](../.github/workflows/coordinator-image.yml), to push the coordinator image to ECR. |
| `AWS_FACTORY_IMAGE_REGION`                                 | The same workflow. Defaults to `us-east-2`.                                                                |
| `AWS_FACTORY_GUIDANCE_PUBLISH_ROLE_ARN`                    | [guidance.yml](../.github/workflows/guidance.yml), to publish agent guidance.                              |
| `FACTORY_GUIDANCE_S3_BUCKET`, `FACTORY_GUIDANCE_S3_REGION` | The same workflow: where the guidance is published.                                                        |
| `QA_WEB_URL`, `QA_API_URL`                                 | [acceptance.yml](../.github/workflows/acceptance.yml), a manual smoke run against a deployment.            |
