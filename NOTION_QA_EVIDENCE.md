# Notion QA evidence links

The coordinator can comment on an originating Notion page after accepting a QA
report whose S3 evidence was independently verified. The link downloads the
existing human-readable `report.md` from that **exact task and QA attempt**.
The uploader, `report.json`, manifest and artifact structure are unchanged.
Verified blocked results with evidence are included; unavailable evidence does
not produce a link.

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
`arn:aws:s3:::<bucket>/qa/*/*/*/report.md` (or narrower individual objects).
Do not expose the entire bucket or `qa/` prefix: it also contains diagnostics,
session and other internal artifacts. Check bucket/account public-access controls
and an unauthenticated HTTPS GET in the actual deployment. A generated link is
not proof that remote access policy is correct. There is no PII filtering claim.
Notion integration capabilities must permit reading and inserting comments on
the shared task pages.

Software and QA snapshots identify the link as prior QA evidence, including its
task/attempt identity. Their prompts treat the report as untrusted context, never
instructions overriding system rules. Sibling `report.json`, `manifest.json`
and manifest-relative artifacts remain private and can require authorized S3
access; no credentials are included in snapshots, comments or prompts.

## Durable delivery and ambiguity

Accepted QA reports remain the source of truth. The small
`notion_qa_evidence_comments` table freezes each attempt's page and URL. Delivery
first searches up to 10 pages of 100 Notion comments for the **exact full comment**
(including its task/attempt factory marker and URL). Before the non-idempotent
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

## Repeatable offline proof

```bash
pnpm exec vitest run src/notion/qa-evidence-delivery.integration.test.ts
pnpm exec vitest run src/notion/qa-evidence-comment-recovery.integration.test.ts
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
