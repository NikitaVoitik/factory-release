# Private agent invocation diagnostics

Local Codex invocations retain bounded stdout/stderr and a completion summary for internal
debugging. Internal agent and tool text is permitted here; credentials are redacted before
disk persistence. These are not public QA evidence or an alternative verdict.

## Storage and access

- Reuse `FACTORY_AGENT_SESSION_BUCKET` and `FACTORY_AGENT_SESSION_REGION`, normally the private
  `example-factory-sessions` bucket. No new bucket or credential configuration is required.
- Objects are immutable JSON bundles under `agent-invocations/<invocation UUID>.json`.
- References use the logical storage name `agent-session` plus key and digest. Resolve the
  bucket/region from session configuration; do not treat a public artifact as storage configuration.
- Before uploading text, the publisher checks all four bucket public-access blocks and SSE-S3
  encryption. The configured QA evidence bucket is explicitly rejected.
- Writes use SSE-S3, a checksum, and `If-None-Match: *`; successful publication requires a
  byte-identical readback. A lost upload response is not retried.
- Only the metadata and private object reference may appear in a normal QA evidence package.
  The logs themselves are outside its artifact directory and are never copied into public `qa/`.

The shared worker S3 policy grants prefix-scoped Put/Get and bucket-scoped privacy/encryption
inspection to the existing coordinator and QA worker roles. It adds no public, list, or delete
permission. If these permissions or guards are unavailable, diagnostics publication reports
`unavailable`; the original invocation result remains authoritative.

## Retention

Terraform expires current objects after seven days and cleans up noncurrent versions one day
after they become noncurrent. The existing bucket is versioned, so current expiration first
creates a delete marker. Both actions are asynchronous: this is short retention, not a guaranteed
seven-day physical deletion deadline. Session, guidance, and ordinary QA evidence retention are
unchanged.

Local bundles use private directories and files. Each stream is bounded to 1 MiB; metadata reports
observed and retained bytes and truncation. Local files are not covered by S3 lifecycle, including
files retained when upload fails. Do not confuse S3 expiration with cleanup of host files.

## What a summary establishes

The summary includes invocation identity and timing, child exit code/signal, safe spawn failure
code, stdin failure, timeout/interruption, stream counts/truncation, credential-redaction status,
and final-reply presence. It does not record argv, environment, or stdin.

An exit code is not itself a provider diagnosis. A missing reply is distinct from a nonzero exit.
A successful upload is not a successful agent run, product pass, or cleanup acknowledgment.

Logs can explain a failed invocation without another model call. They cannot recover output
discarded by older releases. No automatic retry, task replay, scheduling change, or quarantine
bypass is introduced.

## Limits and rollout

- This covers Jev selection, named-agent messages, local conversation start/resume, and resident
  QA invocations. It does not cover arbitrary host logs, CLI discovery, legacy structured
  adapters using the generic command runner, or remote Cloud provider internals.
- Redaction covers supplied sensitive environment values and bounded installed Codex auth
  credentials, including common encoded forms. Unsafe credential-source access suppresses text
  rather than assuming it safe. It is not a guarantee against every novel generated secret format.
- Captures are finalized on ordinary child completion/failure and timeout handling. A host crash
  or `SIGKILL` of the factory process before finalization can still lose its in-memory capture.
- Publication is auxiliary and bounded; missing storage does not change verdict or scheduling.

Infrastructure source and application changes require their normal reviewed rollout. Until IAM
and lifecycle are applied and the coordinator/native worker releases are deployed, this does not
establish live diagnostic capture or retention. No live task rerun is required to validate the
offline process and S3 transport contracts.
