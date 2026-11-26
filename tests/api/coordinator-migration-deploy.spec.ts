import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

const docker = async (...args: string[]) =>
  (
    await execute("docker", args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 }).catch(
      (error) => {
        const failure = v.parse(v.object({ message: v.string(), stdout: v.string() }), error);

        const sanitized = failure.stdout
          .split("\n")
          .filter((line) => line.startsWith("FACTORY_DEPLOY="));

        throw new Error(`${failure.message}\n${sanitized.join("\n")}`);
      },
    )
  ).stdout.trim();

// Appends one migration after the image's newest, so the result is exactly one forward
// migration ahead of the image it is built from. The probe adds an unused table, so the
// application code in both images matches its schema whatever the newest real migration is.
const appendMigration = (suffix: string, sql: string) =>
  `USER root\nRUN last="$(ls src/persistence/migrations | sort | tail -1)" && n="$(expr "\${last%%_*}" + 1)" && name="$(printf "%03d_${suffix}.sql" "$n")" && printf "${sql}\\n" > "src/persistence/migrations/$name" && sed -i "s|\\(.*filename: \\"$last\\" },\\)|\\1\\n  { version: $n, filename: \\"$name\\" },|" src/persistence/database.ts\nUSER node`;

const appendForwardMigration = appendMigration(
  "forward_probe",
  "CREATE TABLE migration_probe (id INTEGER PRIMARY KEY) STRICT;",
);

// A forward migration that fails inside SQLite: the live database must come back unchanged.
const appendFailingMigration = appendMigration("broken", "CREATE TABLE tasks (id TEXT);");

const renameFirstMigration =
  "USER root\nRUN mv src/persistence/migrations/001_initial.sql src/persistence/migrations/001_incompatible.sql && sed -i s/001_initial.sql/001_incompatible.sql/ src/persistence/database.ts\nUSER node";

test("factory host command applies forward migrations from a backup and restores the previous image on failure", async ({
  request: _request,
}, testInfo) => {
  test.skip(process.env.FACTORY_DEPLOY_SMOKE !== "1", "Opt in to isolated Docker socket harness");
  test.setTimeout(20 * 60_000);
  const id = randomUUID();
  const registry = `factory-migrate-registry-${id}`;
  const registryVolume = `factory-migrate-registry-data-${id}`;
  const harness = `factory-migrate-harness-${id}`;
  const coordinator = `factory-migrate-coordinator-${id}`;
  const volume = `factory-migrate-data-${id}`;
  const caddyVolume = `factory-migrate-caddy-${id}`;
  const configVolume = `factory-migrate-config-${id}`;
  const base = process.env.FACTORY_CONTAINER_IMAGE ?? `factory-migrate-base:${id}`;
  const harnessImage = `factory-migrate-harness:${id}`;
  const root = await mkdtemp(join(tmpdir(), "factory-migrate-"));
  const images: string[] = [];

  const receipt = {
    harness: "Real Docker/SQLite; fake AL2023 dnf/systemctl/mount/OS",
    previousVersion: 0,
    candidateVersion: 0,
    taskId: "",
    replaceRefusedMigration: false,
    sameInventoryRefused: false,
    incompatibleInventoryRefused: false,
    failedMigrationRestoredPrevious: false,
    forwardMigrationApplied: false,
    taskRetained: false,
    quarantinedAttemptIgnored: false,
    privateBackupRetained: false,
    cleanedUp: false,
  };

  try {
    if (!process.env.FACTORY_CONTAINER_IMAGE) {
      images.push(base);
      await docker("build", "--platform", "linux/amd64", "-t", base, ".");
    }

    images.push(harnessImage);
    await docker("build", "-t", harnessImage, "tests/api/fixtures/deploy-harness");
    await docker("volume", "create", registryVolume);
    const port = 40000 + (Number.parseInt(id.slice(0, 4), 16) % 20000);
    await docker(
      "run",
      "-d",
      "--name",
      registry,
      "--network",
      "host",
      "-v",
      `${registryVolume}:/var/lib/registry`,
      "-e",
      `REGISTRY_HTTP_ADDR=127.0.0.1:${port}`,
      "registry:2",
    );
    const repository = `127.0.0.1:${port}/factorymigrate`;
    await expect
      .poll(async () =>
        docker("exec", registry, "wget", "-qO-", `http://127.0.0.1:${port}/v2/`).catch(() => ""),
      )
      .toBe("{}");

    const publish = async (name: string, from: string, contents?: string) => {
      const tag = `${repository}:${name}-${id}`;
      images.push(tag);

      if (contents) {
        await writeFile(join(root, "Dockerfile"), `FROM ${from}\n${contents}\n`);
        await docker("build", "--platform", "linux/amd64", "-t", tag, root);
      } else {
        await docker("tag", from, tag);
      }

      await docker("push", tag);

      const reference = await docker(
        "image",
        "inspect",
        tag,
        "--format",
        "{{index .RepoDigests 0}}",
      );

      expect(reference).toMatch(/@sha256:[0-9a-f]{64}$/u);
      images.push(reference);

      return { tag, reference };
    };

    const older = await publish("older", base);
    const candidate = await publish("candidate", base, appendForwardMigration);
    const broken = await publish("broken", older.tag, appendFailingMigration);
    const incompatible = await publish("incompatible", base, renameFirstMigration);

    for (const name of [volume, caddyVolume, configVolume]) {
      // eslint-disable-next-line no-await-in-loop -- independent, cheap volume creation
      await docker("volume", "create", name);
    }

    const mountpoint = (name: string) =>
      docker("volume", "inspect", name, "--format", "{{.Mountpoint}}");

    await docker(
      "run",
      "-d",
      "--name",
      harness,
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      `${volume}:/var/lib/factory`,
      "-v",
      `${caddyVolume}:/var/lib/factory-caddy`,
      "-v",
      `${configVolume}:/etc/factory`,
      "-e",
      `PROOF_CONFIG_SOURCE=${await mountpoint(configVolume)}`,
      "-e",
      `PROOF_DATA_SOURCE=${await mountpoint(volume)}`,
      "-e",
      `PROOF_CADDY_SOURCE=${await mountpoint(caddyVolume)}`,
      "-e",
      `PROOF_COORDINATOR=${coordinator}`,
      harnessImage,
    );
    await docker("cp", "src/deployment/deploy-host.sh", `${harness}:/tmp/deploy-host.sh`);

    const host = (...args: string[]) => docker("exec", harness, ...args);

    const deploy = (image: string, mode: string) =>
      host("bash", "/tmp/deploy-host.sh", "deploy", image, mode, "us-east-2");

    const coordinatorNode = (script: string) =>
      docker("exec", coordinator, "node", "--input-type=module", "-e", script);

    const settled = () =>
      expect
        .poll(
          async () =>
            host(
              "sh",
              "-c",
              'test "$(cat /etc/factory/deployment/stage)" = healthy && flock -n /run/lock/factory-deployment.lock true',
            )
              .then(() => true)
              .catch(() => false),
          { timeout: 45_000 },
        )
        .toBe(true);

    const draining = () =>
      coordinatorNode(
        'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
      );

    const appliedVersion = async () =>
      Number(
        await coordinatorNode(
          'import Database from "better-sqlite3"; const d = new Database("/var/lib/factory/factory.sqlite", { readonly: true }); console.log(d.prepare("SELECT max(version) AS v FROM schema_migrations").get().v); d.close();',
        ),
      );

    const fetchTask = async (taskId: string) =>
      v.parse(
        v.object({ task: v.object({ id: v.string() }) }),
        JSON.parse(
          await coordinatorNode(
            `console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3210/tasks/${taskId}")).json()))`,
          ),
        ),
      ).task.id;

    const selected = () => host("cat", "/etc/factory/deployment/selected");

    const running = () => docker("inspect", coordinator, "--format", "{{.Config.Image}}");

    await deploy(older.reference, "first-install");
    await settled();
    receipt.previousVersion = await appliedVersion();

    const task = v.parse(
      v.object({ id: v.pipe(v.string(), v.uuid()) }),
      JSON.parse(
        await coordinatorNode(
          'const r=await fetch("http://127.0.0.1:3210/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({title:"Synthetic migration task",description:"Survives a forward migration"})});if(r.status!==201)process.exit(1);console.log(JSON.stringify((await r.json()).task));',
        ),
      ),
    );

    receipt.taskId = task.id;

    // A plain replacement never changes the schema.
    await expect(deploy(candidate.reference, "replace")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"migration-mismatch"}',
    );
    receipt.replaceRefusedMigration = true;

    // Migration mode is only for a strict forward extension of the running inventory.
    await expect(deploy(older.reference, "migrate")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"migration-not-forward"}',
    );
    receipt.sameInventoryRefused = true;
    await expect(deploy(incompatible.reference, "migrate")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"migration-not-forward"}',
    );
    receipt.incompatibleInventoryRefused = true;

    for (const check of [running, selected]) {
      // eslint-disable-next-line no-await-in-loop -- sequential host state
      expect(await check()).toBe(older.reference);
    }

    expect(await draining()).toBe("false");

    // The failing migration runs only after drain and a private backup. The previous image
    // and the backed-up database come back, and admission resumes on the previous image.
    await expect(deploy(broken.reference, "migrate")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"migration-restored-previous-pre-resume"}',
    );
    await settled();
    expect(await running()).toBe(older.reference);
    expect(await selected()).toBe(older.reference);
    expect(await draining()).toBe("false");
    expect(await appliedVersion()).toBe(receipt.previousVersion);
    expect(await fetchTask(task.id)).toBe(task.id);
    receipt.failedMigrationRestoredPrevious = true;

    // Regression: a running attempt whose work order is quarantined is recovery history,
    // not live work. The drain ignores it, so the offline lease check must too.
    await coordinatorNode(
      `import Database from "better-sqlite3"; const d = new Database("/var/lib/factory/factory.sqlite"); const q = d.prepare("SELECT id FROM queue_entries WHERE task_id = ?").get("${task.id}"); const now = new Date().toISOString(); d.prepare("INSERT INTO attempts (id, task_id, queue_entry_id, work_type, status, credential_digest, started_at) VALUES ('quarantined-attempt', ?, ?, 'software', 'running', ?, ?)").run("${task.id}", q.id, "a".repeat(64), now); d.prepare("INSERT INTO work_orders (attempt_id, task_id, snapshot_json, status, reserved_at, quarantined_at) VALUES ('quarantined-attempt', ?, '{}', 'quarantined', ?, ?)").run("${task.id}", now, now); d.close();`,
    );

    await deploy(candidate.reference, "migrate");
    receipt.quarantinedAttemptIgnored = true;
    await settled();
    expect(await running()).toBe(candidate.reference);
    expect(await selected()).toBe(candidate.reference);
    expect(await draining()).toBe("false");
    receipt.candidateVersion = await appliedVersion();
    expect(receipt.candidateVersion).toBe(receipt.previousVersion + 1);
    receipt.forwardMigrationApplied = true;
    expect(await fetchTask(task.id)).toBe(task.id);
    receipt.taskRetained = true;

    // The pre-migration backup stays private and root-owned for the operator.
    const backups = await host(
      "sh",
      "-c",
      'for d in /etc/factory/deployment/migration-backup-*/; do stat -c "%u %a" "$d" "${d}factory.sqlite"; done',
    );

    expect(backups.split("\n")).toEqual(["0 700", "0 600", "0 700", "0 600"]);
    receipt.privateBackupRetained = true;

    // An up-to-date host now accepts ordinary replacement of the same inventory.
    await deploy(candidate.reference, "replace");
    await settled();
    expect(await running()).toBe(candidate.reference);
  } finally {
    const errors: string[] = [];

    await docker(
      "rm",
      "-f",
      coordinator,
      `${coordinator}-panel`,
      `${coordinator}-panel-tls`,
      "factory-migration",
      harness,
      registry,
    ).catch(() => undefined);

    for (const name of [volume, caddyVolume, configVolume, registryVolume]) {
      // eslint-disable-next-line no-await-in-loop -- independent cleanup
      await docker("volume", "rm", name).catch(() => undefined);
    }

    await docker("image", "rm", ...images.toReversed()).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    const remaining = await docker("ps", "-a", "--format", "{{.Names}}");

    for (const name of [coordinator, harness, registry]) {
      if (remaining.includes(name)) {
        errors.push(name);
      }
    }

    const remainingVolumes = (await docker("volume", "ls", "--format", "{{.Name}}")).split("\n");
    errors.push(
      ...[volume, caddyVolume, configVolume, registryVolume].filter((name) =>
        remainingVolumes.includes(name),
      ),
    );

    receipt.cleanedUp = errors.length === 0;
    await testInfo.attach("factory-migration-deploy-receipt", {
      body: JSON.stringify(receipt),
      contentType: "application/json",
    });
    expect(errors).toEqual([]);
  }
});
