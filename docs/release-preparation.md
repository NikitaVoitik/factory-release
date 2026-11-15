# Prepare a Factory release before maintenance

Build and publish the candidate and complete its checks while Factory continues
accepting work. The coordinator deployment protocol already pulls the immutable
image, verifies its platform, checks migrations and checks the database **before**
requesting drain. Use that protocol instead of pausing admission during preparation.

## Image publication

Prefer the native Linux amd64 CI builder. A Mac may build an amd64 image, but its
emulated container startup timings do not establish native readiness. Build only
`linux/amd64`, with provenance/SBOM disabled for this single-platform runtime tag.
The normal image workflow now invokes the same publication helper used manually:

```sh
python3 tools/publish-coordinator-image.py \
  --source-image "factory-coordinator:$REVISION" \
  --revision "$REVISION" --registry "$REGISTRY" --region "$REGION" \
  --tag "$UNIQUE_RELEASE_TAG" --archive "$IMAGE_ARCHIVE" > "$PUBLICATION_RECEIPT"
```

Authenticate Docker to ECR separately. The helper explicitly pushes one platform,
checks the exported runtime config's revision/platform, then checks that ECR's
tag points to a runnable image with the digest returned by that platform push.
A tag pointing to an attestation, an index, or a different digest fails without
a release receipt. Verification uses the publisher's existing `DescribeImages`
permission. Publication alone does not
authorize deployment. Do not repeat an uncertain push blindly; inspect the same
immutable tag first. Retain the archive when worker validation needs it.

## Native validation and worker prerequisites

The coordinator and publisher roles have their own ECR permissions. The native
QA worker does not need ECR access. Transfer the image archive through the worker's
existing private S3 access, verify the publication receipt's archive SHA256, and
load it locally. Do not attempt ECR login or widen IAM as part of worker preparation.

Run the following on a prepared native Linux x64 validation host. `$LOCAL_IMAGE`
is the archive's source tag, for example `factory-coordinator:$REVISION`.

```sh
python3 tools/validate-release.py \
  --image "$LOCAL_IMAGE" --revision "$REVISION" \
  --archive "$IMAGE_ARCHIVE" --archive-sha256 "$ARCHIVE_SHA256" \
  --user "$WORKER_USER" --output "$NATIVE_PROOF"
```

If the image is already loaded, omit both archive arguments. Add `--preflight`
to check prerequisites without running suites or producing a validation receipt.
The helper rejects ARM hosts and ARM Docker daemons before running suites. It
loads the prepared Chromium executable from `/opt/product-factory-qa/qa-browser.env`,
supplies Chromium/headless/sandbox settings, and runs the image/deployment suite
and native browser suite with one worker and no retries. Root runs browser checks
as the supplied nonroot user; operator credentials are absent from both suites.
The helper makes no production drain, service, IAM or model calls. Inspect the
Playwright artifacts if a suite fails; a failed suite cannot produce a success receipt.
Each suite keeps separate JSON, HTML and capture directories so root-created
container reports cannot prevent the nonroot browser proof. Their paths are in
the receipt. A failed child command retains a private `0600` diagnostic log next
to the requested receipt; it never prints captured output into the public log.
CI exercises this exact helper as root, followed by the nonroot browser suite,
using runtime tools copied from the candidate image and no provider credentials.
On Ubuntu runners that restrict unprivileged user namespaces, CI loads an
AppArmor profile for the exact installed Chromium executable. The host-wide
restriction and Chromium sandbox remain enabled; production host policy is
unchanged. See [Chromium's AppArmor guidance](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md).

Before modifying the reusable worker, read its installed service configuration
and actual Unix identity; do not assume its user is `factory-qa`. Check whether
code-only preparation accepts that installation and whether dependency/tool pins
match. If full preparation is required, know that before pausing admission.

### QA worker in container mode

A worker installed with `--runner-image` runs the QA agent in a fresh container
from the published image on every boot ([QA runner container](qa-runner-container.md)).
Before maintenance, load the same archive on the idle worker with
`tools/prepare-qa-runner-host.sh` (it verifies the archive SHA256 and the loaded
image ID). Reinstalling with the new image ID and running the installed runner's
`check` phase need the short worker drain described below, like any worker
service change. CI runs the same self-check against the candidate image. Native preparation and code-only
releases do not apply to a container-mode worker.

## Maintenance and cutover

1. Finish source archive/image publication, required CI checks and native proofs.
   Stage the artifacts and check worker/service prerequisites first. Never run
   emulated startup troubleshooting inside the maintenance window.
2. If replacing worker services, use a short explicit drain after preparation.
   Confirm no active leases/turns, install the reviewed source/service inputs,
   verify one fresh worker boot, and return it to the stopped idle state. Do not
   delete boot fences or force-stop a leased worker.
3. Preview and run `pnpm factory deploy coordinator ... --replace` with the
   immutable image from the publication receipt. It performs its own preflight,
   drain, replacement, health verification and resume. Observe the returned SSM
   command ID; do not resubmit an uncertain deployment.
4. Verify admission resumed, source/image revision, database integrity and retained
   tasks. Verify worker source/services separately; coordinator health alone does
   not establish worker readiness. If preparation aborts after an explicit worker
   drain, reconcile the failure and restore admission through the existing control
   protocol when safe; do not leave Factory paused while debugging build tooling.
