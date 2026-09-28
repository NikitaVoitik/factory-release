import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await execute("docker", args, { timeout: 10 * 60_000 });

  return stdout.trim();
}

async function control(container: string, method: "GET" | "POST") {
  const source = `fetch("http://127.0.0.1:3211/drain", {method:${JSON.stringify(method)}})
    .then(response => response.json())
    .then(body => process.stdout.write(JSON.stringify(body)))`;

  const response = await docker("exec", container, "node", "-e", source);

  return v.parse(
    v.object({ draining: v.boolean(), ready: v.boolean(), activeAttempts: v.number() }),
    JSON.parse(response),
  );
}

test("a versioned coordinator image retains SQLite tasks across container replacement", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_CONTAINER_SMOKE !== "1",
    "Requires an explicitly opted-in Docker daemon",
  );
  test.setTimeout(10 * 60_000);

  const id = randomUUID();
  const image = process.env.FACTORY_CONTAINER_IMAGE ?? `factory-coordinator-smoke:${id}`;
  const volume = `factory-coordinator-smoke-${id}`;
  const containers = [`factory-coordinator-smoke-${id}-a`, `factory-coordinator-smoke-${id}-b`];
  const builtHere = !process.env.FACTORY_CONTAINER_IMAGE;
  let imageBuildAttempted = false;
  let volumeCreateAttempted = false;
  let createdTaskId: string | undefined;
  let replaced = false;
  const cleanupErrors: string[] = [];

  const start = async (name: string) => {
    await docker(
      "run",
      "-d",
      "--platform",
      "linux/amd64",
      "--name",
      name,
      "--mount",
      `type=volume,source=${volume},target=/var/lib/factory`,
      "-e",
      "FACTORY_DEPLOY_PORT=3211",
      "-e",
      "FACTORY_HOST=0.0.0.0",
      "-p",
      "127.0.0.1::3210",
      image,
    );

    const binding = await docker("port", name, "3210/tcp");
    const match = /^127\.0\.0\.1:(\d+)$/u.exec(binding);

    if (!match) {
      throw new Error("Coordinator container did not publish a loopback-only port");
    }

    const base = `http://127.0.0.1:${match[1]}`;
    await expect
      .poll(async () => (await fetch(`${base}/tasks/absent`).catch(() => null))?.status ?? 0)
      .toBe(404);

    return base;
  };

  try {
    if (builtHere) {
      imageBuildAttempted = true;
      await docker("build", "--platform", "linux/amd64", "-t", image, ".");
    }

    // Check the published artifact's network default, not only the test's safe `docker -p` use.
    const safeDefault = await docker(
      "image",
      "inspect",
      image,
      "--format",
      '{{range .Config.Env}}{{if eq . "FACTORY_HOST=127.0.0.1"}}yes{{end}}{{end}}',
    );

    expect(safeDefault).toBe("yes");

    volumeCreateAttempted = true;
    await docker("volume", "create", "--label", "purpose=factory-container-smoke", volume);

    const first = await start(containers[0]);

    const created = await fetch(`${first}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Synthetic task on persistent storage",
        description: "Prove the database survives an image replacement.",
        complexity: "S",
      }),
    });

    expect(created.status).toBe(201);
    createdTaskId = v.parse(v.object({ task: v.object({ id: v.string() }) }), await created.json())
      .task.id;

    expect(await control(containers[0], "POST")).toMatchObject({
      draining: true,
      ready: true,
      activeAttempts: 0,
    });
    await docker("rm", "-f", containers[0]);

    const second = await start(containers[1]);
    replaced = true;
    const restored = await fetch(`${second}/tasks/${createdTaskId}`);

    expect(restored.status).toBe(200);
    await expect(restored.json()).resolves.toMatchObject({
      task: { id: createdTaskId, state: "software_queued" },
    });

    await testInfo.attach("coordinator-container-receipt", {
      body: JSON.stringify({
        image,
        createdTaskId,
        drainedBeforeReplacement: true,
        retainedTaskAfterReplacement: true,
      }),
      contentType: "application/json",
    });
  } finally {
    await Promise.all(containers.map((name) => docker("rm", "-f", name).catch(() => undefined)));

    if (volumeCreateAttempted) {
      await docker("volume", "rm", volume).catch(() => undefined);
    }

    if (imageBuildAttempted) {
      await docker("image", "rm", image).catch(() => undefined);
    }

    try {
      const remaining = new Set([
        ...(await docker("ps", "-a", "--format", "{{.Names}}")).split("\n"),
        ...(await docker("volume", "ls", "--format", "{{.Name}}")).split("\n"),
        ...(builtHere
          ? (await docker("image", "ls", "--format", "{{.Repository}}:{{.Tag}}")).split("\n")
          : []),
      ]);

      for (const name of [...containers, volume, ...(builtHere ? [image] : [])]) {
        if (remaining.has(name)) {
          cleanupErrors.push(`Remaining Docker resource: ${name}`);
        }
      }
    } catch {
      cleanupErrors.push("Could not verify Docker cleanup");
    }

    if (!replaced || cleanupErrors.length > 0) {
      await testInfo.attach("coordinator-container-recovery", {
        body: JSON.stringify({ image, volume, containers, createdTaskId, cleanupErrors }),
        contentType: "application/json",
      });
    }
  }

  if (cleanupErrors.length > 0) {
    throw new Error(`Docker smoke cleanup incomplete: ${cleanupErrors.join("; ")}`);
  }
});
