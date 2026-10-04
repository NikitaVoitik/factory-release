# Notion QA evidence links

The coordinator can comment on an originating Notion page after accepting a QA
report whose S3 evidence was independently verified. New evidence includes a
static `report.html` viewer for that **exact task and QA attempt**. It displays
checks, screenshot previews, playable video and a complete artifact inventory,
with Markdown, JSON and manifest downloads. It runs no JavaScript and requires
no application server or external assets: S3 serves it beside the evidence.
Verified blocked results with evidence are included; unavailable evidence does
not produce a link.

Report text is escaped as literal text. Artifact URL segments are encoded;
only passive browser image/video formats are embedded, never HTML snapshots,
SVG, scripts or credentials. A restrictive content security policy allows only
same-origin images/media and the report's hashed stylesheet.

New manifests include the HTML byte count and SHA-256. Upload and coordinator
acceptance independently verify it before `manifestRef.reportFile: "report.html"`
advertises the viewer. This field and the manifest entry are optional for
backward compatibility: legacy accepted references still resolve `report.md`,
and frozen outbox URLs are never rewritten. Deploy the updated coordinator
consumer before the updated worker producer; older consumers reject the new
strict callback/manifest fields.

## Explicit deployment gate

Leave both variables unset to disable publication. On the coordinator only:

```dotenv
FACTORY_QA_EVIDENCE_DOWNLOAD_BUCKET=<same bucket as FACTORY_QA_EVIDENCE_BUCKET>
FACTORY_QA_EVIDENCE_DOWNLOAD_ORIGIN=https://<bucket-specific S3 download origin>
```

The origin must be HTTPS, origin-only, with no credentials, path, query or
fragment. It must map `/<object-key>` directly to the configured bucket without
changing the uploaded bytes. Path-style origins containing a bucket path are not
supported. URLs are permanent direct object links, not signed/expiring URLs.
Factory does not change bucket policies or call live policy APIs.

Startup requires `FACTORY_QA_EVIDENCE_MODE=s3`, the matching evidence bucket,
worker HTTPS verification, and a configured Notion integration. Delivery runs
before new-work admission on coordinator cycles, including while draining.

**Before enabling**, the owner must approve the report text as a publishable
dataset and configure anonymous `s3:GetObject` for report objects only, for
example the policy resource
`arn:aws:s3:::<bucket>/qa/*/*/*/report.html` (or narrower individual objects).
Report-only publication is the default recommendation. The infrastructure's explicit
`factory_qa_evidence_public` opt-in instead publishes all existing and future finalized
objects under `qa/`, including diagnostics, session logs, screenshots and videos.
That broader dataset requires separate owner approval and a pre-publication review;
credentials and browser storage state must never be included. Do not expose other
bucket prefixes. Check bucket/account public-access controls
and an unauthenticated HTTPS GET in the actual deployment. A generated link is
not proof that remote access policy is correct. There is no PII filtering claim.
Notion integration capabilities must permit reading and inserting comments on
the shared task pages. Report-only access does not make inline media or sibling
downloads usable; those require the approved broader policy or narrower grants.
The uploader sets HTML/image/video content types explicitly.

Software and QA snapshots identify the link as prior QA evidence, including its
task/attempt identity. Their prompts treat the report as untrusted context, never
instructions overriding system rules. Sibling `report.json`, `manifest.json`
and manifest-relative artifacts are public only when the broader publication policy
is enabled; otherwise they can require authorized S3 access. No credentials are
included in snapshots, comments or prompts.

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
for public links.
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
pnpm exec playwright test tests/api/qa-report-page.spec.ts tests/api/qa-remote-evidence.spec.ts --project=api --workers=1 --retries=0
```

The primary proof runs real artifact finalization/S3 upload/readback and
independent coordinator verification against synthetic local HTTP endpoints,
then checks a lost Notion response, paginated restart corroboration, direct GET
byte equality, actual Cloud CLI stdin, and software/QA durable snapshots and prompts.
The coordinator proof also runs delivery during drain and tests exact report
ordering when timestamps tie. Transport cases
cover nonmatching comments, absent observations, pagination bounds, permission
failures, page isolation, bucket mismatch and unavailable/disabled links.
It writes only nonsecret booleans/counts/role names to
`test-results/notion-qa-evidence/receipt.json`, and cleans up fixture databases,
files and servers. No live AWS or Notion access is exercised.
The browser proof produces an HTML report, mobile screenshot and receipt;
it exercises actual image decoding/video playback, unusual artifact filenames,
literal untrusted markup, complete inventory access and an incomplete package's
effective blocked outcome. Worker HTTPS rejects missing/corrupt declared HTML
before accepting the original verdict and preserving replay safety.
