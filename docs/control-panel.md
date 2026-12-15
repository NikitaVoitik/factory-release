# Control panel on the coordinator host

The operator console ([client/](../client/README.md)) runs on the coordinator EC2 host at
`https://factory.example.com`. It is optional: without its env file every deploy behaves as
before and nothing below starts.

## Layout

```text
internet :80/:443 ─► factory-control-panel-tls (Caddy, pinned digest, host network)
                        │  reverse_proxy 127.0.0.1:3100
                        ▼
                     factory-control-panel (coordinator image digest, host network,
                        │  UID 1000, private env file and optional read-only GitHub credential file)
                        │  http://127.0.0.1:3213 + FACTORY_CONTROL_PLANE_TOKEN
                        ▼
                     factory-coordinator (bridge network; 0.0.0.0:3213 inside the
                        container, published only as 127.0.0.1:3213 on the host)
```

- **One image.** The coordinator image's `control-panel` Docker stage builds the Next.js
  standalone server and copies only its traced output (about 25 MB, no native addons) to
  `/opt/factory-control-panel`. The coordinator runtime layout under `/app` is unchanged and
  never loads Next.js. The panel container runs the same `repository@sha256` digest as the
  coordinator.
- **Lifecycle.** [deploy-host.sh](../src/deployment/deploy-host.sh) owns both containers. A
  deploy or healthy service start launches the panel and Caddy only after coordinator health and
  admission resume. The systemd unit's `ExecStopPost` removes them whenever the coordinator
  service stops, so restarts, replacements and rollbacks keep them in lockstep. When
  `/etc/factory/control-panel.env` is absent the containers are removed and not started.
- **Validation.** A deploy refuses (`control-panel-configuration`) before any drain if the
  file exists but is not a root-only 0600 regular file, contains keys other than those
  below, uses another API origin, enables preview sign-in, has short or shared secrets, or its
  token differs from `FACTORY_CONTROL_PLANE_TOKEN` in `/etc/factory/runtime.env`. The deploy also
  checks the candidate image contains the panel (`control-panel-image`) and pulls the pinned Caddy
  image (`control-panel-tls-image-pull`) before draining. Service restarts never block the
  coordinator on the panel: an invalid file just leaves the panel down. If the panel cannot
  start after a successful replacement the receipt is `healthy-control-panel-start-failed`
  (the coordinator is healthy and admitting work).
- **Network.** Only Caddy listens publicly. The panel binds `127.0.0.1:3100`; the control-plane
  listener (port 3213, not 3212, which is the worker HTTPS port) is published to host loopback
  only and requires the separate management token. `/control-plane/v1/` is not routed through
  the worker HTTPS listener.
- **Evidence.** `https://factory.example.com/evidence/<task>/<attempt>` is public (no sign-in).
  The panel proxies it to the control plane, which reads the accepted manifest and its files from
  the QA evidence bucket with the coordinator's existing S3 access; the panel holds no AWS
  credentials. Without `FACTORY_QA_EVIDENCE_MODE=s3` pages still show the verdict and checks but
  no files. Preparation sets the coordinator's `FACTORY_QA_EVIDENCE_PAGE_ORIGIN` to
  `FACTORY_UI_URL` whenever this panel is configured, so Notion comments, Slack replies and agent
  prompts link these pages; without the panel, no evidence links are published.
- **TLS.** Caddy obtains and renews the Let's Encrypt certificate for the `FACTORY_UI_URL`
  hostname automatically (HTTP-01/TLS-ALPN-01 on 80/443) and redirects HTTP to HTTPS. Its admin
  API is disabled, its root filesystem is read-only, and certificates persist in
  `/var/lib/factory-caddy/data` (root-only, separate from the SQLite volume).

## Configuration

`coordinator/control-panel.env` in the credential bucket (Docker env-file syntax, no quotes,
spaces or comments after values):

```text
FACTORY_UI_URL=https://factory.example.com
FACTORY_UI_GOOGLE_CLIENT_ID=<web client id>.apps.googleusercontent.com
FACTORY_UI_GOOGLE_CLIENT_SECRET=<web client secret>
FACTORY_UI_SESSION_SECRET=<independent random value, at least 32 characters>
FACTORY_API_ORIGIN=http://127.0.0.1:3213
FACTORY_CONTROL_PLANE_TOKEN=<random value, at least 32 characters>
FACTORY_UI_DEMO=0
```

Secrets may contain `A-Z a-z 0-9 _ . ~ + / = -` (for example `openssl rand -hex 32`). The same
`FACTORY_CONTROL_PLANE_TOKEN=<value>` line must be added to `coordinator/runtime.env`; the session
secret must differ from it. In the Google OAuth web client register the redirect URI
`https://factory.example.com/auth/callback`. Sign-in accepts only verified Workspace
accounts of the domain in `FACTORY_OPERATOR_EMAIL_DOMAIN` (placeholder default `example.com`).
That setting and `FACTORY_GITHUB_ORGANIZATION` are optional keys of the control panel env and
must match the coordinator's values; see [configuration](configuration.md).

## Operator steps

1. **AWS (outside this repository):** DNS `factory.example.com` A record to the coordinator
   Elastic IP; coordinator security group inbound TCP 80 and 443 from the internet (3212 stays
   worker-only; 3100 and 3213 are never opened). Add
   `coordinator/control-panel.env` to the coordinator role's `s3:GetObject` resources in the
   credential bucket policy (`factory-credentials-read`).
2. **Publish** from the designated Mac with private source files (0600):

   ```sh
   python3 tools/factory_credentials.py publish --account-id "$ACCOUNT" --region "$REGION" \
     --profile "$PROFILE" --object coordinator/control-panel.env --source /path/to/control-panel.env
   python3 tools/factory_credentials.py publish --account-id "$ACCOUNT" --region "$REGION" \
     --profile "$PROFILE" --object coordinator/runtime.env --source /path/to/runtime.env
   ```

3. **Prepare** the stopped coordinator with
   [prepare_coordinator_host.py](../tools/prepare_coordinator_host.py) as usual. It passes
   `--control-panel-env` to the credential download, installs `/etc/factory/control-panel.env`
   root-only 0600, refuses `control-panel-token-mismatch`, and prints `"control_panel":
"configured"`. A missing object (or a role without access to it; the coordinator role has no
   `s3:ListBucket`, so S3 reports both as AccessDenied) prints `"not-configured"` and removes any
   previous local copy.
4. **Deploy** an image built from this revision with the normal
   `pnpm factory deploy coordinator --image <ecr repo@sha256> --replace` flow.

## GitHub App credentials

All signed-in workspace users share one GitHub App connection; there is no admin role. GitHub still
controls who can install/configure the app in `example-org`. Register the app with Setup URL
`https://factory.example.com/auth/github/callback` as described in the [client guide](../client/README.md#shared-github-app-connection).

App ID **1234567** is a placeholder for the app's real ID. The private key stays on the designated
Mac until explicitly uploaded. Do not attach it to chat, copy it into this repository, paste it
into shell commands, encode it into a Docker env file, or publish an image containing it.

### Publish from your Mac

Use the reviewed version of `tools/factory_credentials.py` from this change. Prerequisites:
Python 3, OpenSSL, AWS CLI v2, and the existing operator AWS profile with write access to the
Factory credential bucket. Set `ACCOUNT`, `REGION`, and `PROFILE` to your actual Factory AWS
account, credential-bucket region, and operator profile; they are not GitHub values.

From the repository root, replace the PEM filename below with the exact downloaded filename:

```sh
set +x
KEY="$HOME/Downloads/REPLACE-WITH-EXACT-KEY-FILENAME.pem"
chmod 600 "$KEY"
python3 -B tools/factory_credentials.py publish-github-app \
  --account-id "$ACCOUNT" --region "$REGION" --profile "$PROFILE" \
  --app-id 1234567 --private-key-source "$KEY"
```

The command keeps the existing designated-Mac / explicit-profile restriction. It refuses public,
symlinked, hardlinked, encrypted, non-RSA, malformed or undersized keys and source/workspace/evidence
paths. It validates the RSA key with OpenSSL and uploads a single `coordinator/github-app.json`
object containing `appId` and `privateKey`, using S3 SSE-S3 encryption and expected bucket-owner
checks. Key contents stay out of command arguments, logs and shell history. Temporary staging is
private and removed afterward; your original downloaded file remains in place. Existing app
credentials at that object key are replaced, so coordinate rotation with the release operator.

### Prepare and deploy

1. In the **external AWS configuration**, add only
   `arn:aws:s3:::factory-credentials-<ACCOUNT>-<REGION>/coordinator/github-app.json` to the
   coordinator role's exact `s3:GetObject` resources. Do not grant this key to the QA worker or
   give the UI AWS credentials. Do not broaden bucket or prefix access. This repository change
   does not apply IAM changes.
2. Follow [release preparation](release-preparation.md) before maintenance: prepare the reviewed
   tools and candidate image, pass required checks and native proofs, then use the existing
   stopped-host preparation and immutable-image deployment protocol. Do not hand-restart running
   consumers or begin a drain to build/debug the release.
3. `prepare_coordinator_host.py` requests `--github-app-file /etc/factory/github-app.json`
   alongside the panel env. The credential helper validates the bundle before replacing any
   downloaded credentials, installs it as UID/GID `1000:1000`, mode `0400`, and keeps it out of
   both env files. The parent remains root-managed. Replacement is atomic per file, not across
   the full credential set; preparation requires stopped consumers.
4. The deployment command checks the file's type, ownership and mode before draining. It bind-mounts
   it **read-only into the UI container only** at `/run/secrets/factory-github-app.json` and sets
   `FACTORY_GITHUB_APP_CREDENTIALS_FILE` to that path. Neither the coordinator nor Caddy receives
   the file. The UI bounds/parses the file, signs with the key and verifies the app with GitHub.

The bundle is optional, following the panel's existing absence policy: missing or AccessDenied
counts as not configured (S3 cannot distinguish missing from denied without ListBucket). Preparation
removes a previous local bundle on absence or when the panel is absent. Other provider failures or
invalid bundles abort without replacing the installed credential. A configured mounted file that
cannot be read or parsed shows **Unable to verify**; it never falls back to personal credentials.
Removing the S3 object is therefore an explicit unconfiguration action, not a safe rotation step.

### Verify without displaying the key

- Sign into Factory, open **Connections**, and confirm the app can be connected. After installation
  for `example-org`, check the verified app name, repository list and write grants.
- On the host, `sudo stat -c '%u:%g %a' /etc/factory/github-app.json` should report `1000:1000 400`.
  Do not `cat` the bundle or include it in diagnostics.
- Inspect only mount metadata if needed:
  `sudo docker inspect -f '{{json .Mounts}}' factory-control-panel` should show the secret's
  destination with `"RW":false`. Never dump all container environment settings; the panel's
  existing Google/session secrets are still environment values.

### Publishing as the app

With the bundle installed, Factory's coordinator pushes branches and opens PRs as the GitHub App
instead of the personal `github/token` login. The deployment protocol installs
`factory-github-app-token.timer`, and the coordinator service runs the same refresh before every
start. Each refresh runs `src/deployment/github-app-token.ts` from the selected image in a throwaway
container (UID 1000, read-only root, no capabilities) whose only mount is the read-only bundle. It
verifies the app identity and its `example-org` installation (not suspended, `contents` and
`pull_requests` write), then mints a one-hour installation token limited to those permissions plus
`workflows` when granted. The root host script atomically rewrites `/etc/factory/github/hosts.yml`
(`1000:1000 600`), which `gh` and its Git helper read inside the coordinator. The key never enters
the coordinator or agent shells. Refreshes run every 20 minutes.

There is no personal fallback. If a refresh fails while the bundle is installed, a non-installation
token is removed from `hosts.yml`, so publication fails visibly (and an existing installation token
simply expires) rather than publishing under a person's identity. The journal records only
`FACTORY_GITHUB_APP_TOKEN={"status":"..."}` codes such as `github-app-not-installed` or
`github-app-permissions`; inspect them with `journalctl -u factory-github-app-token.service`.
Without the bundle, nothing changes: the downloaded personal login stays in place. The QA worker
still uses `github/token` (including the GitHub Packages token for QA apps).

This slice does not create or install the app on GitHub or upload a real key from this runner.

## Verify

```sh
curl -sI https://factory.example.com/login            # 200 over a Let's Encrypt certificate
curl -sI http://factory.example.com/                   # 308 to https
# On the host (SSM session):
sudo docker ps --filter name=factory-control-panel      # panel and -tls running
sudo docker inspect -f '{{.Config.Image}}' factory-coordinator factory-control-panel  # same digest
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3213/control-plane/v1/snapshot  # 401
```

Then sign in with a Google account of the configured domain and confirm the overview loads live data. To
disable the panel, delete the S3 object, rerun preparation (or remove the local file) and deploy
or restart the coordinator service.
