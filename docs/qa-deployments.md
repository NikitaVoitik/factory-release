# Read-only QA deployment metadata

Factory exposes `deployments.get_active_deployment` and
`deployments.list_recent_deployments` to QA when the worker is installed with
`--qa-deployments`. Both accept `repository` (`client`, `server`, `parser` or
`social-data-package`); history also accepts `limit` from 1 to 20 (default 5).
Only configured targets are queried. The root helper makes fixed GET requests to
Vercel and Render; callers cannot supply URLs, methods or credentials.

## Active version and candidate signoff

Vercel resolves the exact staging hostname alias to its READY deployment, rather
than choosing the newest successful preview. Render resolves the configured
service, verifies its repository and optional custom hostname, and requires one
live deployment. Failed or queued newer deployments remain visible in history.

The QA runner captures active deployments once, before the agent turn. For
each affected staging repository it resolves the last linked PR's merge-result
commit using GitHub, fetches both immutable commits and checks Git ancestry.
This accepts newer deployments and the client's mirror workflow's extra empty
trigger commit. It rejects older source, wrong hosts, incomplete source history,
and unavailable credentials. Such a result is `blocked`, preserving behavior
observations; it does not invent a product defect or start repair from a
deployment mismatch. The runner states its result in the agent's instructions:
when it verified the candidate, the agent treats staging observations as
candidate results and does not re-verify provenance with the lookup tools.

Open PRs keep the existing local routing. Only affected staging repositories
require candidate proof; an unconfigured staging backend does not block a local
client-only task. Tasks without linked PRs can collect baseline evidence without
candidate source proof. Packages without their own deployment cannot be proven
from an unrelated backend Git SHA; an affected staging package remains blocked
until package provenance is available.

This is control-plane evidence from before testing. It is not a per-response
application version stamp, proof of browser behavior or detection of a deployment
that changed during QA. The agent still
runs when preflight is blocked so the existing conversation/checkpoint contract
and diagnostic observations are retained.

## Private configuration

Keep a mode `0600` JSON file outside Git checkouts, workspaces and evidence.
Use the smallest provider permissions available for the account. Provider roles
and token scopes vary; the Factory interface itself exposes only metadata GETs.
Do not paste tokens into chat, command arguments, logs or Terraform.

```json
{
  "vercelToken": "PRIVATE_VALUE_IN_OPERATOR_FILE_ONLY",
  "renderToken": "PRIVATE_VALUE_IN_OPERATOR_FILE_ONLY",
  "targets": [
    {
      "repository": "client",
      "provider": "vercel",
      "projectId": "prj_REPLACE",
      "teamId": "team_REPLACE",
      "hostname": "staging.example.com",
      "gitRepository": "example-deploy-org/example-org-client"
    },
    {
      "repository": "server",
      "provider": "render",
      "serviceId": "srv_REPLACE",
      "hostname": "api.staging.example.com",
      "gitRepository": "example-org/server"
    },
    {
      "repository": "parser",
      "provider": "render",
      "serviceId": "srv_REPLACE",
      "gitRepository": "example-org/parser"
    }
  ]
}
```

`teamId` is optional for personal Vercel projects. Render's `hostname` is optional
for internal services. Tokens are required only for providers in `targets`.
There can be at most four targets, one per repository. Unknown fields fail closed.
Use the actual hostname from the worker's staging runtime configuration.

Publish using the existing Mac credential tool:

```sh
python3 tools/factory_credentials.py publish \
  --account-id 123456789012 --region us-east-2 --profile product \
  --object worker/deployments.json \
  --source /absolute/private/path/deployments.json
```

The worker's exact-key S3 policy must include `worker/deployments.json`.
Coordinator reads remain denied by the existing `worker/*` bucket policy.
When an operator installs the updated code on a verified idle AL2023 worker,
add `--qa-deployments` to the existing `--qa-app-runtime` installer invocation.
The installer also copies `tools/qa-deployments.ts` beside the root helper.
It configures the root helper path and worker feature flag; credential sync
installs `/etc/factory-private/deployment-metadata/deployments.json` as root:root
`0600` with its own root:root `0700` directory. The shared runtime root retains
its existing traversal permissions for the worker's authentication directories.
Existing workers retain their installed behavior until explicitly updated.
The helper starts before credential sync and reads this private file per lookup,
so a first install or a refreshed credential is used after that boot's download.
No installation starts a QA lease. Use the reserved-mailbox and fresh-boot
lifecycle for deployment verification; never restart an active lease.

Keys are absent from the native agent environment, tool responses and evidence.
This shares the backend env helper's EC2 instance-role limitation: root-owned
files do not prevent an adversarial network-enabled agent from obtaining the
shared instance role and reading its allowed S3 objects. Separate identities or
IMDS/network isolation are needed for that stronger boundary.

## Evidence and local verification

Tool calls are acknowledged after their sanitized query/receipt is appended and
fsynced to `diagnostics/deployment-lookups.jsonl`; a failed call records its
reason (`invalid_call` or `helper_unavailable`) there too. After the turn, the
runner writes `diagnostics/deployment-verification.json` with its pre-QA snapshot,
required merge commits and ancestry results. The existing evidence collector
includes these diagnostics in the manifest and S3 package. Provider env values,
logs, tokens and raw API bodies are not retained.

```sh
pnpm exec vitest run src/worker/qa-deployment-catalog.test.ts \
  src/worker/deployments-mcp.integration.test.ts \
  src/worker/qa-deployment-verification.test.ts \
  src/worker/deployment-credentials.integration.test.ts \
  src/worker/adapters/structured-qa.test.ts
pnpm check
```

The provider fixtures follow the official Vercel alias/deployment APIs and Render
service/deploy APIs. MCP verification runs a real Node subprocess and Unix socket;
source proof uses real Git graphs including the client mirror trigger commit.
These are local contracts, not a fresh EC2 lease or a live provider credential
verification. Deploy separately and verify with a fresh QA invocation.
