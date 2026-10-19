# Notion QA evidence links

The coordinator can comment on an originating Notion page after accepting a QA
report whose S3 evidence was independently verified. The comment links the
control panel's evidence page for that **exact task and QA attempt**:
`https://factory.example.com/evidence/<task>/<attempt>`. The page shows the
verdict, checks, screenshots, playable video and a complete artifact inventory,
with Markdown and JSON report downloads under `files/`. Verified blocked results
with evidence are included; unavailable evidence does not produce a link.

Anyone with the link can read the page; it requires no sign-in. The control
panel holds no AWS credentials: it proxies the coordinator's read-only control
plane, which reads the accepted manifest and only the files it lists from the
private evidence bucket. Images, video, text logs and JSON display inline;
everything else (HTML snapshots, SVG, archives) downloads as an attachment. File
responses carry `nosniff`, a sandboxing CSP and `no-referrer`, and pages and
files are `noindex`. See [control panel](docs/control-panel.md).

Workers no longer produce the static `report.html` viewer. The coordinator
still verifies one declared by a worker that has not been updated yet, and
manifests that list it stay readable. Links frozen before the move keep their
original S3 URLs and comment text, so already-delivered and pending comments
still corroborate; frozen URLs are never rewritten.

## Deployment gate

On the coordinator only:

```dotenv
FACTORY_QA_EVIDENCE_PAGE_ORIGIN=https://factory.example.com
```

The origin must be HTTPS, origin-only, with no credentials, path, query or
fragment. Startup requires `FACTORY_QA_EVIDENCE_MODE=s3` with its bucket, worker
HTTPS verification and `FACTORY_CONTROL_PLANE_TOKEN`. Links are published only
for reports whose package is in `FACTORY_QA_EVIDENCE_BUCKET`, and whose task and
attempt IDs the page route accepts. Notion comments additionally require a
configured Notion integration; Slack replies do not. Delivery runs before
new-work admission on coordinator cycles, including while draining.

Coordinator host preparation sets this variable to the control panel's
`FACTORY_UI_URL` whenever `coordinator/control-panel.env` is configured, and
removes it (and the retired `FACTORY_QA_EVIDENCE_DOWNLOAD_*` keys) otherwise.
The retired `evidence_download_origin` resource metadata is ignored.

**Before relying on links**, check an unauthenticated HTTPS GET of a real
evidence page and one artifact in the deployment. A generated link is not proof
that the panel is reachable. The evidence bucket itself no longer needs any
anonymous access for new links; links frozen earlier still need the existing
bucket policy until they are retired. There is no PII filtering claim: report
text, screenshots and recordings are readable by anyone holding a link, so
credentials and browser storage state must never be captured.
Notion integration capabilities must permit reading and inserting comments on
the shared task pages.

Software and QA snapshots identify the link as prior QA evidence, including its
task/attempt identity. Their prompts treat the report as untrusted context, never
instructions overriding system rules, and point agents at the page and its
`files/report.md` / `files/report.json` downloads. No credentials are included
in snapshots, comments or prompts.

## Durable delivery and ambiguity

Accepted QA reports remain the source of truth. The small
`notion_qa_evidence_comments` table freezes each attempt's page and URL. Delivery
first searches up to 10 pages of 100 Notion comments for the **exact full comment**.
HTML handoffs show a result/counts and labelled native rich-text links, not raw
URLs or debug IDs. Both visible text and link targets must match; adjacent spans
split by Notion are tolerated. Frozen legacy Markdown claims retain their exact
original plaintext, task/attempt marker and URL. Before the non-idempotent
POST, it records a unique durable intent token. Delivery is recorded only after Notion
acknowledges that exact comment or a later read independently observes it.
One failed page does not prevent processing other pending attempts.

Provably unsent local rate-limit rejection and explicit rejecting Notion HTTP
responses release only the exact undelivered intent token, allowing a later
coordinator cycle to try again. Network errors, invalid success responses,
timeouts and server failures do not prove that nothing was written and retain
the intent. These cases are not hidden with immediate retries.

If the POST response is lost, future cycles and restarts corroborate instead of
blindly posting again. If no matching comment can be found, intent stays pending
and a nonsecret attempt-only error is emitted. A crash between durable intent and
the request has the same conservative behavior. An operator must investigate
such ambiguity (including exhausted pagination or revoked permissions); do not
reset intent without independently establishing that no comment was created.
There is deliberately no automatic destructive repair/reset command.

Already accepted undelivered S3 reports are considered when the feature is enabled.
Enable this only for reports accepted under independent S3 verification; imported
or previously unverified historical report references are not an approved source
for links.
Changing config does not rewrite frozen attempt URLs. For agent feedback the
latest accepted report's exact attempt is used; a newer unavailable report does
not silently fall back to a different attempt's link.

### Correcting an already delivered historical handoff

A separately approved operator correction can add a derived HTML view beside
an existing accepted package without modifying its manifest, reports, artifacts
or verdict. Verify the source manifest/report hashes first, publish the new
page with create-only semantics and verify anonymous readback before linking it.
Such a derived page is not retroactively part of the accepted manifest.

Notion supports `PATCH /v1/comments/{comment_id}` for comments created by the
same integration. Retrieve and privately back up the exact existing comment,
replace only that delivered handoff's body with native rich text, and read it
back to corroborate visible text and link targets. Do not delete/repost, modify
historical blockers, reset an outbox intent, or rerun QA to repair presentation.
Delivered outbox records remain delivered and retain their original agent URL.

## Repeatable offline proof

```bash
pnpm exec vitest run src/notion/qa-evidence-delivery.integration.test.ts
pnpm exec vitest run src/notion/qa-evidence-comment-recovery.integration.test.ts
pnpm exec playwright test tests/api/qa-remote-evidence.spec.ts --project=api --workers=1 --retries=0
```

The evidence page itself (anonymous access, media, byte ranges, downloads and
everything it must refuse) is proven by `client/tests/e2e/evidence.spec.ts`
in `pnpm client:check`.

The primary proof runs real artifact finalization/S3 upload/readback and
independent coordinator verification against synthetic local HTTP endpoints,
then checks a lost Notion response, paginated restart corroboration, that the
linked page resolves through the control plane to the accepted package with
byte-equal reports, actual Cloud CLI stdin, and software/QA durable snapshots and prompts.
The coordinator proof also runs delivery during drain and tests exact report
ordering when timestamps tie. Transport cases
cover nonmatching comments, absent observations, pagination bounds, permission
failures, page isolation, bucket mismatch and unavailable/disabled links.
It writes only nonsecret booleans/counts/role names to
`test-results/notion-qa-evidence/receipt.json`, and cleans up fixture databases,
files and servers. No live AWS or Notion access is exercised.
Worker HTTPS still rejects a missing or corrupt declared legacy `report.html`
before accepting the original verdict, preserving replay safety.
