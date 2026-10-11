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

test("factory host command switches SQLite safely and restores only a pre-admission compatible image", async ({
  request: _request,
}, testInfo) => {
  test.skip(process.env.FACTORY_DEPLOY_SMOKE !== "1", "Opt in to isolated Docker socket harness");
  test.setTimeout(15 * 60_000);
  const id = randomUUID();
  const registry = `factory-deploy-registry-${id}`;
  const registryVolume = `factory-deploy-registry-data-${id}`;
  const harness = `factory-deploy-harness-${id}`;
  const coordinator = `factory-deploy-coordinator-${id}`;
  const volume = `factory-deploy-data-${id}`;
  const base = process.env.FACTORY_CONTAINER_IMAGE ?? `factory-deploy-base:${id}`;
  const harnessImage = `factory-deploy-harness:${id}`;
  const root = await mkdtemp(join(tmpdir(), "factory-deploy-"));
  const images: string[] = [];

  const receipt = {
    harness: "Real Docker/SQLite; fake AL2023 dnf/systemctl/mount/OS",
    image: "",
    taskId: "",
    cleanedUp: false,
    dependencyBootstrap: false,
    dependencyFailurePreservedActiveImage: false,
    firstInstallRefusedExisting: false,
    retainedDatabaseRestoredOnFreshHost: false,
    migrationMismatchRefused: false,
    retainedAfterReplacement: false,
    preAdmissionFailureRestoredPrevious: false,
    supervisorRestartSelectedVerifiedImage: false,
    restartResumeAcknowledgementLostFailsClosed: false,
    stageFlushFailurePreservedPausedAdmission: false,
    healthyStartupSerializedWithDeployment: false,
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
    const repository = `127.0.0.1:${port}/factorytest`;
    await expect
      .poll(async () =>
        docker("exec", registry, "wget", "-qO-", `http://127.0.0.1:${port}/v2/`).catch(() => ""),
      )
      .toBe("{}");

    const publish = async (name: string, contents?: string) => {
      const tag = `${repository}:${name}-${id}`;
      images.push(tag);

      if (contents) {
        await writeFile(join(root, "Dockerfile"), `FROM ${base}\n${contents}\n`);
        await docker("build", "--platform", "linux/amd64", "-t", tag, root);
      } else {
        await docker("tag", base, tag);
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

      return reference;
    };

    const good = await publish("good");
    const next = await publish("next", 'LABEL factory.proof="replacement"');

    const incompatible = await publish(
      "incompatible",
      "USER root\nRUN mv src/persistence/migrations/001_initial.sql src/persistence/migrations/001_incompatible.sql && sed -i s/001_initial.sql/001_incompatible.sql/ src/persistence/database.ts\nUSER node",
    );

    const unhealthy = await publish("unhealthy", 'CMD ["node","-e","process.exit(1)"]');
    await docker("volume", "create", volume);
    const source = await docker("volume", "inspect", volume, "--format", "{{.Mountpoint}}");
    await docker(
      "run",
      "-d",
      "--name",
      harness,
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      `${volume}:/var/lib/factory`,
      "-e",
      `PROOF_DATA_SOURCE=${source}`,
      "-e",
      `PROOF_COORDINATOR=${coordinator}`,
      harnessImage,
    );
    await docker("cp", "src/deployment/deploy-host.sh", `${harness}:/tmp/deploy-host.sh`);

    const deploy = (image: string, mode: string) =>
      docker("exec", harness, "bash", "/tmp/deploy-host.sh", "deploy", image, mode, "us-east-2");

    const startupSettled = () =>
      expect
        .poll(
          async () =>
            docker(
              "exec",
              harness,
              "sh",
              "-c",
              'test "$(cat /etc/factory/deployment/stage)" = healthy && flock -n /run/lock/factory-deployment.lock true',
            )
              .then(() => true)
              .catch(() => false),
          { timeout: 45_000 },
        )
        .toBe(true);

    const host = (...args: string[]) => docker("exec", harness, ...args);
    const actions = () => host("cat", "/tmp/dependency-actions");
    const resetActions = () => host("sh", "-c", ": > /tmp/dependency-actions");
    const restoreDependencies = () => host("sh", "-c", "cp /proof/templates/* /proof/bin/");

    const missingDependencies = (names: string[]) =>
      host("rm", ...names.map((name) => `/proof/bin/${name}`));

    const dependencyFailure = async (args: string[], code: string) => {
      // Capture the actual host stdout/stderr, not the docker helper's sanitized error.
      await host(
        "sh",
        "-c",
        'bash /tmp/deploy-host.sh "$@" > /tmp/dependency-receipt 2>&1; test "$?" = 1',
        "proof",
        ...args,
      );
      expect(await host("cat", "/tmp/dependency-receipt")).toBe(
        `FACTORY_DEPLOY={"status":"${code}"}`,
      );
      const trace = await actions();
      expect(trace).not.toContain("docker pull");
      expect(trace).not.toContain("docker exec");
      expect(trace).not.toContain("factory-coordinator.service");
    };

    const deployArgs = ["deploy", good, "first-install", "us-east-2"];

    await missingDependencies(["docker", "aws"]);
    await resetActions();
    // Invalid configuration and existing ownership must refuse even before package actions.
    await host("chmod", "644", "/etc/factory/runtime.env");
    await dependencyFailure(deployArgs, "runtime-configuration");
    expect(await actions()).not.toContain("dnf");
    await host("chmod", "600", "/etc/factory/runtime.env");
    await host("touch", "/etc/systemd/system/factory-coordinator.service");
    await dependencyFailure(deployArgs, "existing-installation");
    expect(await actions()).not.toContain("dnf");
    await host("rm", "/etc/systemd/system/factory-coordinator.service");

    await host("touch", "/tmp/fail-dnf");
    await dependencyFailure(deployArgs, "dependency-install");
    expect(await actions()).toContain("dnf install -y docker awscli-2");
    await host("test", "!", "-e", "/etc/factory/deployment/selected");
    await host("test", "!", "-e", "/etc/systemd/system/factory-coordinator.service");
    await host("rm", "/tmp/fail-dnf");

    await restoreDependencies();
    await host("touch", "/tmp/aws-v1");
    await resetActions();
    await dependencyFailure(deployArgs, "aws-cli-version");
    expect(await actions()).not.toContain("dnf");
    await host("rm", "/tmp/aws-v1");

    // One package is missing: install only that package; daemon failure still gates pull.
    await restoreDependencies();
    await missingDependencies(["aws"]);
    await host("touch", "/tmp/fail-docker-start");
    await resetActions();
    await dependencyFailure(deployArgs, "docker-start");
    expect(await actions()).toContain("dnf install -y awscli-2");
    expect(await actions()).not.toContain("dnf install -y docker");
    await host("rm", "/tmp/fail-docker-start");

    // With both present, a real pull failure proves bootstrap does not call dnf.
    await resetActions();
    await expect(deploy(`${repository}@sha256:${"0".repeat(64)}`, "first-install")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"image-pull"}',
    );
    expect(await actions()).not.toContain("dnf");
    expect(await actions()).not.toContain("systemctl restart");

    await missingDependencies(["docker", "aws"]);
    await resetActions();
    await deploy(good, "first-install");
    const bootstrap = (await actions()).split("\n");
    expect(bootstrap.filter((action) => action.startsWith("dnf "))).toEqual([
      "dnf install -y docker awscli-2",
    ]);
    const installedAt = bootstrap.indexOf("dnf install -y docker awscli-2");
    const enabledAt = bootstrap.indexOf("systemctl enable docker.service");
    const startedAt = bootstrap.indexOf("systemctl start docker.service");
    const verifiedAt = bootstrap.indexOf("docker info");
    const pulledAt = bootstrap.indexOf("docker pull");
    expect(installedAt).toBeLessThan(enabledAt);
    expect(enabledAt).toBeLessThan(startedAt);
    expect(startedAt).toBeLessThan(verifiedAt);
    expect(verifiedAt).toBeLessThan(pulledAt);
    expect(await actions()).not.toContain("systemctl restart");
    receipt.dependencyBootstrap = true;

    await startupSettled();
    const originalContainer = await docker("inspect", coordinator, "--format", "{{.Id}}");

    const activeDependencyFailure = async (invocation: string[], code: string) => {
      await resetActions();
      await dependencyFailure(invocation, code);
      const trace = await actions();
      expect(trace).not.toContain("dnf");
      expect(trace).not.toContain("systemctl start");
      expect(trace).not.toContain("systemctl stop");
      expect(await docker("inspect", coordinator, "--format", "{{.Id}}")).toBe(originalContainer);
      expect(await host("cat", "/etc/factory/deployment/selected")).toBe(good);
      expect(
        await docker(
          "exec",
          coordinator,
          "node",
          "-e",
          'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
        ),
      ).toBe("false");
    };

    const checkMissingDependency = async (missing: string, code: string) => {
      await missingDependencies([missing]);
      await activeDependencyFailure(["deploy", next, "replace", "us-east-2"], code);
      await activeDependencyFailure(["serve"], code);
      await restoreDependencies();
    };

    for (const [missing, code] of [
      ["docker", "docker-missing"],
      ["aws", "aws-cli-missing"],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- each case changes the same host's installed commands
      await checkMissingDependency(missing, code);
    }

    // Verification-stage startup must also fail without installing packages or resuming.
    await host("sh", "-c", "printf 'verify\\n' > /etc/factory/deployment/stage");
    await missingDependencies(["aws"]);
    await resetActions();
    await dependencyFailure(["serve"], "aws-cli-missing");
    expect(await actions()).not.toContain("dnf");
    await restoreDependencies();
    await host("sh", "-c", "printf 'healthy\\n' > /etc/factory/deployment/stage");
    receipt.dependencyFailurePreservedActiveImage = true;

    const task = v.parse(
      v.object({ id: v.pipe(v.string(), v.uuid()) }),
      JSON.parse(
        await docker(
          "exec",
          coordinator,
          "node",
          "-e",
          'const r=await fetch("http://127.0.0.1:3210/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({title:"Synthetic deploy task",description:"Persist across actual factory host command",complexity:"S"})});if(r.status!==201)process.exit(1);console.log(JSON.stringify((await r.json()).task));',
        ),
      ),
    );

    // Simulate a lost host: discard service/selection metadata, retaining the
    // actual SQLite volume and its synthetic task. Restoration must validate
    // that database before installing a service or admitting any work.
    await host("systemctl", "stop", "factory-coordinator.service");
    await host(
      "rm",
      "/etc/factory/deployment/selected",
      "/etc/factory/deployment/stage",
      "/etc/systemd/system/factory-coordinator.service",
    );
    await expect(deploy(good, "first-install")).rejects.toThrow("existing-installation");
    await host("mv", "/var/lib/factory/factory.sqlite", "/var/lib/factory/retained.sqlite");
    await expect(deploy(good, "restore-host")).rejects.toThrow("restore-database-required");
    await host("mv", "/var/lib/factory/retained.sqlite", "/var/lib/factory/factory.sqlite");
    await expect(deploy(incompatible, "restore-host")).rejects.toThrow("restore-database-mismatch");
    await host("test", "!", "-e", "/etc/systemd/system/factory-coordinator.service");
    await host("test", "!", "-e", "/etc/factory/deployment/selected");
    await deploy(good, "restore-host");
    await startupSettled();
    expect(
      v.parse(
        v.object({ id: v.pipe(v.string(), v.uuid()) }),
        JSON.parse(
          await docker(
            "exec",
            coordinator,
            "node",
            "-e",
            `const r=await fetch("http://127.0.0.1:3210/tasks/${task.id}");if(r.status!==200)process.exit(1);console.log(JSON.stringify((await r.json()).task));`,
          ),
        ),
      ).id,
    ).toBe(task.id);
    await expect(deploy(good, "restore-host")).rejects.toThrow("existing-installation");
    receipt.retainedDatabaseRestoredOnFreshHost = true;

    await expect(deploy(good, "first-install")).rejects.toThrow();
    await expect(deploy(incompatible, "replace")).rejects.toThrow();
    expect(await docker("inspect", coordinator, "--format", "{{.Config.Image}}")).toBe(good);
    await resetActions();
    await deploy(next, "replace");
    expect(await actions()).not.toContain("dnf");
    expect(await actions()).not.toContain("systemctl start docker.service");
    expect(await actions()).not.toContain("systemctl restart");
    expect(await docker("inspect", coordinator, "--format", "{{.Config.Image}}")).toBe(next);
    await expect(deploy(unhealthy, "replace")).rejects.toThrow();
    expect(await docker("inspect", coordinator, "--format", "{{.Config.Image}}")).toBe(next);
    expect(
      await docker(
        "exec",
        coordinator,
        "node",
        "-e",
        'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
      ),
    ).toBe("false");
    expect(await docker("exec", harness, "cat", "/etc/factory/deployment/stage")).toBe("healthy");

    const restored = v.parse(
      v.object({ task: v.object({ id: v.string(), state: v.string() }) }),
      JSON.parse(
        await docker(
          "exec",
          coordinator,
          "node",
          "-e",
          `console.log(JSON.stringify(await (await fetch("http://127.0.0.1:3210/tasks/${task.id}")).json()))`,
        ),
      ),
    );

    expect(restored.task).toMatchObject({ id: task.id, state: "software_queued" });
    const selected = await docker("exec", harness, "cat", "/etc/factory/deployment/selected");
    expect(selected).toBe(next);
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await docker("exec", harness, "systemctl", "start", "factory-coordinator.service");
    await expect
      .poll(
        async () =>
          docker(
            "exec",
            coordinator,
            "node",
            "-e",
            'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
          ).catch(() => ""),
        { timeout: 45_000 },
      )
      .toBe("false");

    // Hold the healthy-start service at its last health gate while a replacement is submitted.
    await startupSettled();
    await docker("exec", harness, "mkfifo", "/tmp/health-release");
    await docker("exec", harness, "touch", "/tmp/block-health");
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await docker("exec", harness, "systemctl", "start", "factory-coordinator.service");
    await expect
      .poll(
        async () =>
          docker("exec", harness, "test", "-f", "/tmp/health-blocked")
            .then(() => true)
            .catch(() => false),
        { timeout: 45_000 },
      )
      .toBe(true);
    await expect(deploy(next, "replace")).rejects.toThrow(
      'FACTORY_DEPLOY={"status":"deployment-locked"}',
    );
    await docker("exec", harness, "sh", "-c", "printf 'release\\n' > /tmp/health-release");
    await expect
      .poll(
        async () =>
          docker(
            "exec",
            coordinator,
            "node",
            "-e",
            'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
          ).catch(() => ""),
        { timeout: 45_000 },
      )
      .toBe("false");

    // A failed durability barrier must prevent the resume request, not just lose its receipt.
    await startupSettled();
    await docker("exec", harness, "touch", "/tmp/fail-stage-sync");
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await docker("exec", harness, "systemctl", "start", "factory-coordinator.service");
    await expect
      .poll(
        async () =>
          docker("exec", harness, "test", "-f", "/tmp/stage-sync-failed")
            .then(() => true)
            .catch(() => false),
        { timeout: 45_000 },
      )
      .toBe(true);
    expect(
      await docker(
        "exec",
        coordinator,
        "node",
        "-e",
        'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
      ),
    ).toBe("true");
    await docker("exec", harness, "rm", "/tmp/fail-stage-sync");
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await docker("exec", harness, "systemctl", "start", "factory-coordinator.service");
    await expect
      .poll(
        async () =>
          docker(
            "exec",
            coordinator,
            "node",
            "-e",
            'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
          ).catch(() => ""),
        { timeout: 45_000 },
      )
      .toBe("false");

    await startupSettled();
    await docker("exec", harness, "touch", "/tmp/lose-resume-ack");
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await docker("exec", harness, "systemctl", "start", "factory-coordinator.service");
    await expect
      .poll(
        async () =>
          docker("exec", harness, "test", "-f", "/tmp/resume-ack-lost")
            .then(() => true)
            .catch(() => false),
        { timeout: 45_000 },
      )
      .toBe(true);
    expect(
      await docker(
        "exec",
        coordinator,
        "node",
        "-e",
        'console.log((await (await fetch("http://127.0.0.1:3211/drain")).json()).draining)',
      ),
    ).toBe("false");
    expect(await docker("exec", harness, "cat", "/etc/factory/deployment/stage")).toBe(
      "resume-uncertain",
    );
    await docker("exec", harness, "systemctl", "stop", "factory-coordinator.service");
    await expect(
      docker("exec", harness, "/usr/local/lib/factory/deploy-host.sh", "serve"),
    ).rejects.toThrow('FACTORY_DEPLOY={"status":"incomplete-deployment"}');
    await expect(docker("inspect", coordinator)).rejects.toThrow();

    Object.assign(receipt, {
      image: next,
      taskId: task.id,
      firstInstallRefusedExisting: true,
      migrationMismatchRefused: true,
      retainedAfterReplacement: true,
      preAdmissionFailureRestoredPrevious: true,
      supervisorRestartSelectedVerifiedImage: true,
      restartResumeAcknowledgementLostFailsClosed: true,
      stageFlushFailurePreservedPausedAdmission: true,
      healthyStartupSerializedWithDeployment: true,
    });
  } finally {
    const errors: string[] = [];

    await docker("rm", "-f", coordinator, harness, registry).catch(() => undefined);

    await docker("volume", "rm", volume).catch(() => undefined);
    await docker("volume", "rm", registryVolume).catch(() => undefined);

    await docker("image", "rm", ...images.toReversed()).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    const remaining = await docker("ps", "-a", "--format", "{{.Names}}");

    for (const name of [coordinator, harness, registry]) {
      if (remaining.includes(name)) {
        errors.push(name);
      }
    }

    const remainingVolumes = (await docker("volume", "ls", "--format", "{{.Name}}")).split("\n");

    const remainingImages = (
      await docker("image", "ls", "--format", "{{.Repository}}:{{.Tag}}")
    ).split("\n");

    errors.push(
      ...[volume, registryVolume].filter((name) => remainingVolumes.includes(name)),
      ...images.filter((image) => remainingImages.includes(image)),
    );

    receipt.cleanedUp = errors.length === 0;
    await testInfo.attach("factory-deploy-receipt", {
      body: JSON.stringify(receipt),
      contentType: "application/json",
    });
    expect(errors).toEqual([]);
  }
});
