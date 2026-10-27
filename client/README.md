# Factory control plane

Next.js 16 App Router console built with shadcn (`base-lyra` style on Base UI), Tailwind 4, local
Geist and JetBrains Mono fonts, and the shared Factory Oxlint policy. Production runs the traced
standalone build from the coordinator image on the coordinator host at https://factory.example.com
(see the root README, "Control panel").

## Project structure

```text
src/
  app/
    (console)/          Signed-in pages sharing the sidebar layout: /, /tasks, /agents, /connections
    login/              Sign-in page
    evidence/           Public QA evidence pages and their file routes (no sign-in)
    api/factory/        Authenticated proxy to the Factory control plane
    auth/, demo/        Google sign-in routes and the local preview sign-in
    globals.css         Tailwind import and theme tokens only
  components/
    ui/                 shadcn components; add more with `pnpm dlx shadcn@latest add <name>`
    app-sidebar.tsx …   Console shell: sidebar, header, page header, status badges
  features/
    factory/            Snapshot polling, actions, task selection and formatting
    overview/ tasks/ task-detail/ agents/ connections/ admission/ auth/
  server/auth.ts        Server-only session and Google identity checks
  lib/                  `cn`, shared control-plane contracts
```

Style with Tailwind utilities and the theme tokens in `globals.css` (`primary`, `active`,
`success`, `warning`, `info`, `muted`). Prefer an existing shadcn component over custom markup.

## Supported operations

- Overview: current attempts, the queue, blocked/quarantined tasks, worker slots, and agent roles.
- Tasks: search/filter the 200 latest task records, inspect attempts and history, compare QA checks,
  see tested revisions, inspect evidence completeness/warnings and confirmed Notion delivery, and
  open the full evidence page.
- Evidence: `/evidence/<task>/<attempt>` shows one accepted QA attempt (verdict, checks,
  screenshots, video, every artifact and the report downloads) to anyone with the link.
- Controls: pause/resume admission, import a new Notion task into implementation, retry a settled
  blocked implementation, replay a completed QA trigger, and synchronize pending evidence delivery. Pausing leaves active work
  running. Retrying uses the observed task version and refuses active/quarantined/native-held work.
- Agents and connections: inspect current model, reasoning, invocation, connector, plugin and
  integration configuration. These settings are read-only. GitHub App setup, account linking and
  agent configuration editing require future backend capabilities; no pretend controls are shown.

QA follows its original trigger. `Prepped` selects candidate/local QA; `In QA` verifies staging.
**Retry QA** in task details replays the last QA attempt's saved trigger and task inputs, without
changing Notion status or starting implementation. Previous attempts and reports remain available.
It is unavailable if the latest attempt was not QA, its Notion trigger is missing, or work remains
queued, active, quarantined, or held by a native QA session. The target selection is preserved;
this is a new QA run, not a guarantee that staging or a branch still points at the old commit.
The console offers no unguarded worker start/stop or quarantine recovery actions.

## Authentication and transport

Google OIDC checks the ID-token signature, issuer, client audience, expiry, nonce, verified email,
and exact Google Workspace hosted domain `example.com`. Authorization-code exchange uses PKCE and
an expiring signed state cookie. Verified accounts receive an eight-hour signed session.
Every server proxy request verifies the session. Mutations require the configured same origin.

`/evidence/` is the one deliberate exception: it is readable without signing in. It only reaches
the control plane's read-only evidence routes for an accepted attempt whose ID pair matches, and
only files listed in that attempt's manifest. Screenshots, video, text logs and JSON display
inline; anything else (HTML snapshots, SVG, archives) is an `attachment`. Every file response
carries `nosniff`, a sandboxing CSP, `no-referrer` and `noindex`, and pages are `noindex`.
Browser calls stay on the Next.js origin; the Factory credential stays server-side.

Set server-only variables using `.env.example`:

- `FACTORY_UI_URL`: canonical HTTPS console origin; localhost HTTP is supported for development.
- `FACTORY_UI_GOOGLE_CLIENT_ID` / `FACTORY_UI_GOOGLE_CLIENT_SECRET`: Google OAuth Web client.
- `FACTORY_UI_SESSION_SECRET`: independently generated random secret, at least 32 characters.
- `FACTORY_API_ORIGIN`: Factory control-plane origin. Loopback HTTP (`http://127.0.0.1:<port>`) is
  accepted in every environment because it never leaves the host; production uses
  `http://127.0.0.1:3213`. Any other origin must be HTTPS with a publicly trusted certificate; the
  proxy never bypasses TLS verification.
- `FACTORY_CONTROL_PLANE_TOKEN`: separate random management credential shared with Factory.
- `FACTORY_UI_DEMO`: leave `0` outside an isolated local preview.

Register `${FACTORY_UI_URL}/auth/callback` as an authorized redirect URI for your Google OAuth Web
client. Enable access for your Workspace organization and provide its client ID/secret privately.
Never put credentials in `NEXT_PUBLIC_*` variables or commit `.env` files.

The Factory backend must run the matching code with `FACTORY_CONTROL_PLANE_TOKEN` configured.
Management routes under `/control-plane/v1/` are served only by a separate authenticated listener on
loopback port 3213 (`FACTORY_CONTROL_PLANE_PORT`; 3212 is the worker HTTPS port). They are not routed
through the worker HTTPS listener, and worker attempt credentials do not grant management access. The control plane needs no schema
migration. Responses contain allowlisted operator fields. Successful actions record actor, action
and time in coordinator logs without credentials or request bodies.

## Local development and preview

```sh
pnpm install --frozen-lockfile
pnpm client
```

For an isolated preview, run `pnpm client:demo:backend` in one terminal. In another:

```sh
FACTORY_UI_URL=http://127.0.0.1:3100 \
FACTORY_API_ORIGIN=http://127.0.0.1:3218 \
FACTORY_CONTROL_PLANE_TOKEN=synthetic-demo-management-token-1234567890 \
FACTORY_UI_SESSION_SECRET=isolated-ui-session-secret-1234567890abcdef \
FACTORY_UI_DEMO=1 pnpm client
```

Open `http://127.0.0.1:3100/demo`. Set `FACTORY_DEMO_PORT` (and the matching
`FACTORY_API_ORIGIN`) when 3218 is already in use; `client:check` honours the same variable. Preview sign-in requires explicit opt-in and two loopback origins.
Its in-memory dataset is labeled **Preview data**. It never reads the real Factory database or cloud
credentials, calls provider APIs, or launches workers. Controls use the real handler against this
throwaway data. Stop both servers to discard it. The published synthetic credentials above must
never be used against a live Factory.

## Verification

```sh
pnpm --filter factory-client exec playwright install chromium
pnpm client:check
pnpm exec playwright test tests/api/control-plane.spec.ts --project=api --workers=1
```

`client:check` runs formatting, strict Oxlint, route generation/type checks, a production build and
Playwright contracts at desktop/mobile sizes. Tests use an isolated backend and independently signed
synthetic sessions. They verify evidence navigation, admission behavior, imports/retries, anonymous,
expired and wrong-domain denial, and cross-origin rejection. Successful interactions attach
screenshots; failures retain screenshots, traces and videos. Google itself is not contacted in CI.
Root lint/typecheck and hooks also cover the client. The coordinator process never loads Next.js;
the image carries only the panel's traced standalone output.

## Production deployment

`pnpm build` emits a standalone server (`output: "standalone"`) at
`.next/standalone/client/server.js` with its static assets; `pnpm start` serves that same artifact on
127.0.0.1:3100, which is what the Playwright contracts exercise. The coordinator image builds it in a
separate Docker stage and copies only the traced output to `/opt/factory-control-panel`. The
coordinator host runs it as the `factory-control-panel` container behind Caddy; see the root README,
"Control panel", for configuration and rollout.
