# Private QA repository environments

The owner maintains the repository `.env` snapshots in the private credential
bucket. Factory downloads them as root and, when the app runtime is enabled,
prepares fixed profiles for each QA invocation. Backend values stay with the
startup helper; the agent chooses application commands without receiving those
values in its native shell or prompt.

## Publish from the Mac

Save each file outside any Git checkout, workspace or evidence directory, with
mode `0600`. Do not paste its contents into chat or commands. Use the existing
credential publisher with an explicit private file path:

```sh
python3 tools/factory_credentials.py publish \
  --account-id 123456789012 --region us-east-2 --profile "$AWS_PROFILE" \
  --object qa-env/server.env --source /absolute/private/path/server.env
```

Supported product keys are `qa-env/client.env`, `qa-env/server.env`,
`qa-env/parser.env` and `qa-env/social-data-package.env`. The same publisher
accepts `operator-env/factory.env` as an operator-only backup. The QA worker and
coordinator are explicitly denied `operator-env/*`; Factory control settings are
not part of the product download set.

Each payload must be nonempty UTF-8, at most 128 KiB, with no NUL bytes. It is
preserved verbatim, never evaluated as shell code. Application dotenv validation
belongs to the backend. Use staging/test credentials and update this object when
the QA configuration changes. Terraform manages permissions, never secret values.

## Download onto the worker

Install the credential tool in a root-managed directory using the normal host
preparation process. The standalone command downloads only the selected QA env;
it does not refresh Codex/GitHub/TLS credentials or restart services:

```sh
sudo /usr/bin/python3 -I /opt/product-factory-qa/credentials/factory_credentials.py \
  download-qa-env --account-id 123456789012 --region us-east-2 --repository server
```

The repository defaults to `server`; choose `client`, `parser` or
`social-data-package` for the other product files. It installs
`/etc/factory-private/qa-env/REPOSITORY.env` as `root:root` mode `0600`,
inside a `root:root` mode `0700` directory. Existing files are atomically replaced
only after download and validation succeed. Symlinks, hardlinks and exposed or
writable destination paths are refused. A failed fetch preserves the previous
file; it does not silently use a previous file as a successful fresh download.
Do not change the env while an application using it is running.

For one download per worker boot, add `--download-qa-envs` to the normal
`install-qa-worker-service.py` invocation **on a verified idle worker**, after
publishing all four product objects and applying its IAM permission. The stored
configuration uses `qa_envs_download: true`. Existing installations default to
disabled. An opted-in startup fails before attempting a lease if any required
product object is missing or invalid. Never restart an active lease to refresh
these files.

## Access boundary

The files stay outside source, agent workspaces and evidence. Their contents are
not merged into `runtime.env`, `runtime.json`, Codex prompts or the agent's native
environment. Only the root app helper reads backend files. It supplies them to
the application containers; application code and root administrators remain
trusted. The client profile excludes the staging password and credential-like
`NEXT_PUBLIC_*` fields before it becomes agent-readable.

The worker role receives `s3:GetObject` for the four exact product keys. The
coordinator is explicitly denied the entire `qa-env/*` prefix, and runtime roles
cannot publish or delete objects. **This is local-file protection, not complete
agent isolation:**
the native agent currently shares the worker Unix identity and EC2 role with the
Factory supervisor. Its network-enabled shell could obtain role credentials
through IMDS and fetch these product objects again. Do not claim the S3 copy is
inaccessible to agents. A hard boundary requires separating agent and supervisor
privileges, including AWS access, before exposing sensitive production credentials.

Verification uses synthetic payloads and actual Linux file permissions:

```sh
sudo python3 -B -m unittest discover -s tools -p test_qa_env.py
```

The tests verify nonroot read denial, byte-preserving replacement, fail-closed
downloads, redirect/exposure refusal and payload-free receipts. AWS is simulated;
this does not prove that a particular live S3 object has been published.

## Per-invocation application runtime

| Selected setup                  | Client profile                           | Factory dependencies                                               |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| Staging frontend and backend    | No local env or app                      | None                                                               |
| Local frontend, staging backend | Same-origin `/api/proxy`, staging API    | None                                                               |
| Local frontend and backend      | Same-origin proxy to the isolated server | PostgreSQL 17 with pgvector, one Redis shared by server and parser |

The client app container has a 6 GiB memory budget; other app containers retain
3 GiB. Budget these together with the native worker, browser and local dependency
services when choosing the worker instance. Application containers retain
`DAC_OVERRIDE` and `FOWNER` so installs can replace checkout-owned generated
files; supplied env mounts stay read-only and all other capabilities are dropped.

Start verification after dependency installation succeeds. Require the selected
browser route to finish loading and a relevant visible control to work. A job ID,
dev-server ready message, or HTTP 200 response headers alone are insufficient.
Use the supplied command's `job-status REPOSITORY JOB_ID` action to inspect process
exits and memory kills before restarting an app. The runner saves job receipts in
`diagnostics/app-runtime.json` before cleanup, including jobs from stopped apps.

Factory prepares both client profiles privately and exposes the selected one as
`client/.env`. Server, parser, social-data-package and signaling receive their
private `.env` only for local-backend runs. Each exposed file uses a read-only bind mount: the
native agent cannot write, replace or unlink it. Backend env files also deny
native reads. Other repositories' env files are hidden by empty mounts inside
each app container. Docker socket access stays with the root helper.

Local DB host/user/name/password, SSL settings, Redis hosts/ports/passwords,
server port, client/server URLs and cookie domain are Factory-owned overrides.
They replace downloaded staging settings before both build and runtime. The
parser's `REDIS_HOST` and `REDIS_MAIN_SERVICE_HOST` both point at the server's
Redis: the server enqueues `parser-transcribe` there and reads parser results
from it. PostgreSQL uses a fresh volume and `CREATE EXTENSION vector`; Redis must
answer before the helper admits commands. `DB_SYNC=false`: the agent chooses and runs
the candidate's migrations and seeds. There is no staging database copy or
automatic entitlement/auth bypass.

Signaling has no uploaded snapshot. For local-backend runs Factory generates its
whole profile: `PORT` (the worker's `FACTORY_QA_LOCAL_SIGNALING_PORT`, default 4444) and a per-run random `COLLAB_JWT_SECRET`, which also replaces the server
snapshot's value so the server's collab tickets verify locally. The local client
profile points `NEXT_PUBLIC_SIGNALING_URL` (`ws://`) and
`NEXT_PUBLIC_SIGNALING_HTTP_URL` at that port; the staging client profile keeps
the snapshot's signaling URLs. The agent installs and starts signaling itself.

The native agent chooses/fetches/checks out candidate branches and uses the
helper for installs, migrations, seeds, builds, tests and application startup:

```sh
node /opt/product-factory-qa/service/qa-app-command.ts --manifest MANIFEST exec server -- npm run migration:run
node /opt/product-factory-qa/service/qa-app-command.ts --manifest MANIFEST start client -- npm run dev -- --hostname 0.0.0.0 --port WEB_PORT
node /opt/product-factory-qa/service/qa-app-command.ts --manifest MANIFEST logs client JOB_ID
node /opt/product-factory-qa/service/qa-app-command.ts --manifest MANIFEST stop client
```

Factory supplies the manifest path, URLs and command syntax in each invocation.
Commands run at `/workspace/REPOSITORY` in persistent per-run Node containers:
Node 22 for client/server/social-data-package/signaling and Node 24 for parser. `npm` is
available; agents can use the candidate's pinned package manager via `npx`.
Server, parser and social-data-package containers install private `@example-org`
packages from GitHub Packages: worker `--qa-envs` sync installs the existing
`github/token` object (which must include `read:packages`) as root-only
`/etc/factory-private/qa-env/github-packages.token`. Each prepare refuses a missing
or malformed token, writes a root-only per-run npm user config containing only
the `npm.pkg.github.com` auth token, mounts it read-only and sets
`NPM_CONFIG_USERCONFIG`. The checkout's own `.npmrc` scope registry still applies.
The token is never placed in repository envs or container env, helper output
redacts it, and release removes the per-run file. The client has no private
packages and receives none of this.
App servers must bind `0.0.0.0`; only the selected `127.0.0.1` frontend/API ports,
plus the signaling port for local-backend runs, are exposed to the native browser. Container-created files may be root-owned;
agents modify them through the helper. Never change or override supplied envs,
read backend secret files, or invoke Docker from the agent.

Foreground command output and background logs redact known supplied credential
values. This is not a general data-loss prevention boundary: generated tokens,
encoded values or deliberate disclosure by modified application code are not
guaranteed to be removed. Capture only sanitized output in evidence. Missing
external secret files (for example a service-account JSON referenced by an env)
remain explicit setup blockers; the helper does not fabricate them.

Factory releases app containers, env mounts, networks and database/cache data
before evidence finalization. A watchdog also interrupts active commands and
cleans up when the owning invocation process exits, or after one hour. Root
state survives a service crash so the next start can recover partial resources.
The worker checks the helper's idle receipt before acknowledging clean execution;
an unavailable helper or failed cleanup keeps cleanup uncertain.

## Operator enablement and verification

This feature is opt-in. Existing workers continue their installed behavior until
an operator installs the new code, IAM permission and service configuration on a
verified idle host. Preparing or installing it does not start a QA lease.

1. Publish all four snapshots and apply the worker's exact-key S3 read permission.
2. Prepare the native worker as usual. Copy the app preparation script to a
   root-managed directory and run `sudo bash prepare-qa-app-runtime.sh` on an idle
   AL2023 host. This installs/starts Docker and pinned public Node packages.
   In [container mode](qa-runner-container.md), `prepare-qa-runner-host.sh`
   replaces both preparation scripts.
3. Place `qa-app-runtime.ts`, `qa-deployments.ts`, `qa-app-command.ts` and `qa-app-runtime.service`
   beside the existing installer/runner/unit in their root-managed source
   directory. Add `--qa-app-runtime` to the normal worker installer invocation;
   it implies `--download-qa-envs`. Do not grant Docker access to the worker UID.
4. Use the coordinator's normal reserved-mailbox/power-on lifecycle for a fresh
   verification. Do not restart an active lease to install this feature.

The real service contract uses synthetic credentials and no model sessions:

```sh
sudo env PATH="$PATH" FACTORY_QA_APP_SMOKE=1 \
  FACTORY_QA_APP_PROOF_DIRECTORY=/var/lib/qa-app-proof \
  python3 -B -m unittest discover -s tools -p test_qa_app_runtime.py
```

Run from a root-owned copy of the helper, test and dotenv/valibot packages on a
Linux host with Docker. The acceptance workflow prepares that copy. Tests verify
real SQL/vector/cache writes, env precedence and serialization, agent-selected
startup, host HTTP access, helper CLI access, read/write denial, output redaction,
cleanup admission, missing-snapshot refusal and owner-exit cleanup during an
active command. Each test writes a names-only JSON proof with its result and
cleanup confirmation; envs and raw private application logs are never evidence.
