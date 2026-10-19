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
                        │  UID 1000, --env-file /etc/factory/control-panel.env only)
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
`https://factory.example.com/auth/callback`. Sign-in accepts only verified `example.com`
Workspace accounts.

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

## Verify

```sh
curl -sI https://factory.example.com/login            # 200 over a Let's Encrypt certificate
curl -sI http://factory.example.com/                   # 308 to https
# On the host (SSM session):
sudo docker ps --filter name=factory-control-panel      # panel and -tls running
sudo docker inspect -f '{{.Config.Image}}' factory-coordinator factory-control-panel  # same digest
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3213/control-plane/v1/snapshot  # 401
```

Then sign in with a `example.com` Google account and confirm the overview loads live data. To
disable the panel, delete the S3 object, rerun preparation (or remove the local file) and deploy
or restart the coordinator service.
