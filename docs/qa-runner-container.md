# QA runner container (fresh per boot)

The QA worker EC2 instance stays as it is: one reusable instance that the
coordinator starts for leases and stops after its idle window. What changes is
what the QA agent runs in. In container mode the service runs the agent's
supervisor in a **fresh container from one pinned image on every boot**, and
resets every runtime directory before it starts. Nothing an agent did on an
earlier boot is visible to a later one.

The image is the coordinator image (same digest), which already contains Node,
Codex, gh, pnpm, the factory source and its production dependencies. It now also
contains the lockfile-pinned Playwright MCP Chromium (with FFmpeg and its Debian
libraries) and `procps`. A Factory release is therefore one image digest for the
coordinator and the QA worker.

Native mode (the previous behavior) is unchanged and remains the rollback path.
The installer selects container mode only when `--runner-image` is given.

## What runs where

| Host (AL2023)                                                                 | Runner container (per boot)                      |
| ----------------------------------------------------------------------------- | ------------------------------------------------ |
| systemd unit, `run-qa-worker.py` as root (`sync`, `launch`, `teardown`)       | `run-qa-worker.py run`, then the warm supervisor |
| Docker; root-only socket                                                      | Codex, gh, pnpm, git, Chromium, factory source   |
| Credential sync from S3 each boot (unchanged)                                 | Codex/gh auth, Playwright secrets (mounted)      |
| Root QA app helper (`product-factory-qa-apps.service`) and its app containers | Talks to the helper through its private socket   |
| Node 22.21.1 and dotenv/valibot for the helper, **copied from the image**     |                                                  |
| Scratch root `/var/lib/product-factory-qa/scratch`, emptied at every boot     | Same paths, bind-mounted                         |

## Boot sequence

1. `sync` (root, `ExecStartPre`): verifies the installed image ID is loaded and
   linux/amd64, checks the host is idle and the boot fence is unused, removes any
   runner container left from an earlier boot, waits until the app helper has
   finished its own crash recovery (it only listens afterwards), then **resets
   the scratch root**. Then it downloads credentials as before, writes
   `runtime.json` and the boot fence.
2. `launch` (root, `ExecStart`): requires this boot's fence and `runtime.json`,
   re-checks the image, and `exec`s an attached `docker run --rm` of the runner.
   systemd's stop signal reaches the runner through the Docker CLI.
3. `run` (inside the container, as the worker UID): refuses to run outside a
   runner container, validates tools and the image's browser settings, the
   private auth files and the app socket, checks `gh auth status` and
   `codex login status`, then `exec`s `reusable-worker-main.ts` as before.
4. `teardown` (root, `ExecStopPost`): always removes the runner container, even
   after a failed or killed start.

The coordinator protocol, mailbox, boot fence, leases, idle stop and recovery
are unchanged.

### The reset

The installer creates the scratch root (root-owned, `0755`) with a root-owned
marker file. At each boot `sync` refuses to touch anything unless the root, its
ancestors and the marker are root-managed, the configured roots are exactly
`home`, `workspaces`, `artifacts` and `runs` under it, there are no other
entries, none of them is a symlink, and no mount point lies at or under it
(mounts do not survive a reboot, so one there means something is wrong). It
then deletes each tree with GNU `rm -rf --one-file-system` (no recursion limit,
never follows symlinks planted inside) and recreates it empty, owned by the
worker, `0700`.

Deletion is synchronous: about 1.5 s for 200k small files on local disk. A cold
EBS cache after power-on is slower. systemd's 180 s `TimeoutStartSec` bounds the
whole `sync` (stale-runner removal, the helper wait, the reset and the credential
download); a boot that exceeds it fails closed before any lease, within the
coordinator's 5-minute boot deadline. If it is ever too slow, a dedicated
volume recreated at boot is the next step; operator recovery would then need its
backups on that volume, because it moves session caches with a same-filesystem
rename.

Within one boot, warm sessions keep their workspaces and checkpoint caches as
before. Across boots, the coordinator's S3 checkpoints are authoritative: a
conversation continues from S3 and repositories are cloned again.

## Isolation

The flags are built in one place (`confinement_options` in
`tools/run-qa-worker.py`) and used by the service, its self-check and the E2E
fixture.

| Setting                                                                 | Why                                                                                          |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `--user UID:GID`, `--cap-drop ALL`, `no-new-privileges`                 | Same nonroot identity as native; no capability in any set                                    |
| `--security-opt seccomp=/etc/product-factory-qa/qa-runner-seccomp.json` | Docker's default profile plus `clone`, `unshare`, `mount`, `umount2`, `pivot_root`, `chroot` |
| `--security-opt apparmor=unconfined`                                    | No-op on AL2023 (no AppArmor); Ubuntu's `docker-default` denies bwrap's mounts               |
| `--network host`                                                        | IMDSv2 with hop limit 1, loopback app ports, private coordinator name                        |
| `--pid host`                                                            | The root app helper watches the agent's PID through host `/proc`                             |
| `--pull never`, image by ID                                             | Exactly the installed image; nothing is fetched at boot                                      |
| `--log-driver none`, `--ulimit core=0`                                  | No container logs or core dumps on disk                                                      |
| `--shm-size 2g`                                                         | Chromium                                                                                     |

Mounts (all at their host paths, so the app helper, recovery and the agent agree
on file names): the service config, the service directory and boot state
(read-only), the TLS trust directory (read-only), the Codex and gh auth
directories, the Playwright secrets file (read-only), the app helper socket and
the four scratch roots. The root `runtime.env`, the private QA app envs,
deployment metadata, recovery backups and the Docker socket are never mounted.

Compared with native mode, every setting above is additive except `--network
host` and `--pid host`, which keep exactly the visibility the native agent had.

### Why a custom seccomp profile

Codex's workspace-write shell sandbox uses bwrap, and Chromium's sandbox uses
user namespaces. Measured on 2026-11-07 with Codex 0.159.2 and the pinned MCP
Chromium:

- Docker's default profile: bwrap fails with "No permissions to create a new
  namespace".
- Default plus `clone`, `unshare`, `mount`, `umount2`, `pivot_root`: Codex works;
  Chromium aborts on `chroot`.
- Plus `chroot`: both work. The capability-gated remainder (`bpf`,
  `perf_event_open`, `setns`, `keyctl`, the new mount API, ...) stays denied.

Regenerate with `python3 tools/qa-runner-seccomp.py > tools/qa-runner-seccomp.json`
(the upstream profile is pinned by URL and SHA-256).

### Self-check

`tools/qa-runner-check.ts` runs inside a fresh runner with the production
confinement and fails unless: the process is nonroot with every capability set
empty, `NoNewPrivs` is set and a seccomp filter is active; the Docker socket is
absent; `ps`, git, gh, pnpm and codex run; `/dev/shm` is at least 1 GiB; the
image's browser settings are complete; `setns`, `keyctl` and `perf_event_open`
fail with the profile's `EPERM`; a Codex workspace-write sandbox blocks a write
outside its workspace; and sandboxed Chromium launches and records video. Each
weaker variant fails it at the expected step: unconfined or looser seccomp,
Docker's default profile, root, an added capability, no `no-new-privileges`, a
mounted Docker socket and a 64 MB `/dev/shm`.

The self-check runs without the production mounts. Those are covered by the
unit tests and by a root test that runs the exact `launch` argv against the real
image until the first networked credential check (`ProductionRunPathTests`).

## Prepare and cut over

Follow [release preparation](release-preparation.md): build and publish the
image, keep its archive and receipt, and prepare everything before maintenance.

1. On the idle worker, from a root-managed copy of the reviewed `tools/`:

   ```sh
   sudo bash prepare-qa-runner-host.sh --image-id "$IMAGE_ID" \
     --archive "$IMAGE_ARCHIVE" --archive-sha256 "$ARCHIVE_SHA256"
   ```

   This installs Docker and the credential-sync prerequisites, verifies and
   loads the archive (no ECR access), and copies Node and the app helper packages
   from the image to `/opt/product-factory-qa/host`. `$IMAGE_ID` is the loaded
   image ID (`docker image inspect --format '{{.Id}}'`), not a tag.

2. Drain as in release preparation, disable the unit, then reinstall with the
   usual arguments, **without** `--factory-root`, `--workspace-root`,
   `--artifact-root` and `--agent-run-root`, and with:

   ```sh
   --runner-image "$IMAGE_ID" [--scratch-root /var/lib/product-factory-qa/scratch]
   ```

   Place `qa-runner-seccomp.json` beside the installer, runner and unit in their
   root-managed source directory. The installer creates the scratch root (it
   refuses to adopt a nonempty one) and installs the profile to
   `/etc/product-factory-qa/`.

3. Prove the installed image before enabling the unit:

   ```sh
   sudo /usr/bin/python3 -I /opt/product-factory-qa/service/run-qa-worker.py \
     check --config /etc/product-factory-qa/service.json
   ```

   It prints the check receipt and fails closed.

4. Re-enable and verify one fresh, coordinator-controlled boot, as for any
   worker service change.

### Later releases

A new release is a new image digest: load its archive with
`prepare-qa-runner-host.sh`, reinstall with the new `--runner-image`, run
`check`, and verify a fresh boot. The native code-only preparation
(`prepare-qa-worker.sh --code-only-from`) does not apply to container mode and
refuses its configuration.

### Rollback

Reinstall without `--runner-image`, with the previous native roots. Native
preparation under `/opt/product-factory-qa` and the native checkout are left in
place by container preparation.

## Known differences and follow-ups

- The operator-curated `worker/codex-config.toml` must not reference host-only
  paths (for example `/opt/product-factory-qa/bin`); inside the runner, tools are
  under `/usr/local/bin` and the factory source is `/app`.
- The root app helper bind-mounts `.env` files into workspaces after the runner
  starts; the workspace mount uses `rslave` propagation so they appear inside.
  Only the mount option is unit-tested; confirm it on the real worker.
- The first lease after each power-on clones and installs from scratch; pnpm's
  store lives in the per-boot HOME. Measure this on the real worker.
- Chromium is read-only in the image. An agent cannot `playwright install`
  another browser version into it.
- The native release validation (`validate-release.py`) still uses the host's
  native Chromium, so a validation host still needs native preparation. Moving
  that validation into the runner image is a follow-up.
- Not yet run on the real AL2023 x86-64 worker. CI exercises the runner on
  Ubuntu amd64, where AppArmor profiles allow only the image's bwrap and
  Chromium to create user namespaces (the host-wide restriction stays on); the sandbox results above were measured on Linux
  arm64 with the same flags.
