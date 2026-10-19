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
      "FACTORY_START_DRAINED=1",
      "-e",
      "FACTORY_SOFTWARE_AGENT_EXECUTABLE=/usr/local/bin/node",
      "-e",
      "FACTORY_SOFTWARE_LOG_ROOT=/var/lib/factory/artifacts",
      "-e",
      "FACTORY_SOFTWARE_AGENT_ARGS=[\"-e\",\"process.stdin.resume();process.stdin.on('end',()=>console.log('null'))\"]",
      "-e",
      "FACTORY_HOST=0.0.0.0",
      "-p",
      "127.0.0.1::3210",
      image,
    );

    // Docker's run acknowledgement can precede published-port metadata visibility.
    let binding = "";

    await expect
      .poll(async () => {
        binding = await docker("port", name, "3210/tcp");

        return binding;
      })
      .toMatch(/^127\.0\.0\.1:\d+$/u);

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

    // The same digest carries the control panel's standalone server, outside the coordinator
    // runtime: /app keeps only the root production dependencies, never Next.js.
    expect(
      await docker(
        "run",
        "--rm",
        "--platform",
        "linux/amd64",
        "--network",
        "none",
        image,
        "sh",
        "-c",
        "test -f /opt/factory-control-panel/client/server.js && test -d /opt/factory-control-panel/client/.next/static && test ! -e /app/node_modules/next && test ! -e /app/client && echo packaged",
      ),
    ).toBe("packaged");

    // Every panel page and route in the source tree is compiled into the image. A broad
    // build-context ignore for runtime `artifacts/` once dropped the public evidence route.
    const sourceRoutes = (await execute("git", ["ls-files", "client/src/app"])).stdout
      .split("\n")
      .filter((file) => /\/(page\.tsx|route\.ts)$/u.test(file))
      .map((file) => file.replace(/^client\/src\/app\//u, "").replace(/\.tsx?$/u, ".js"));

    expect(sourceRoutes).toContain("evidence/[taskId]/[attemptId]/artifacts/[artifactId]/route.js");

    const compiledRoutes = await docker(
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--network",
      "none",
      image,
      "sh",
      "-c",
      "cd /opt/factory-control-panel/client/.next/server/app && find . -name page.js -o -name route.js",
    );

    expect(compiledRoutes.split("\n").map((path) => path.replace(/^\.\//u, ""))).toEqual(
      expect.arrayContaining(sourceRoutes),
    );

    // Packaging is an offline image-user contract, independent of operator authentication.
    const runtimeTools = v.parse(
      v.object({
        uid: v.number(),
        home: v.string(),
        architecture: v.string(),
        codexVersion: v.string(),
        codexCloudHelp: v.string(),
        githubVersion: v.string(),
        githubHelp: v.string(),
        softwareInvocation: v.object({ input: v.string(), completion: v.string() }),
      }),
      JSON.parse(
        await docker(
          "run",
          "--rm",
          "--platform",
          "linux/amd64",
          "--network",
          "none",
          image,
          "node",
          "-e",
          `const {execFileSync} = require("node:child_process");
           const {accessSync, constants, existsSync, mkdirSync} = require("node:fs");
           const home = process.env.HOME;
           for (const directory of [home, home + "/.codex", home + "/.config/gh"]) {
             mkdirSync(directory, {recursive: true});
             accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
           }
           for (const file of [home + "/.codex/auth.json", home + "/.config/gh/hosts.yml"]) {
             if (existsSync(file)) throw new Error("Image contains CLI authentication");
           }
           const run = (file, args) => execFileSync(file, args, {encoding: "utf8"}).trim();
           import("./src/worker/agent-config.ts").then(async ({loadAgentConfig, requireAgentInvocation}) => {
             const software = await loadAgentConfig("software");
             process.stdout.write(JSON.stringify({
               uid: process.getuid(), home, architecture: process.arch,
               codexVersion: run("/usr/local/bin/codex", ["--version"]),
               codexCloudHelp: run("/usr/local/bin/codex", ["cloud", "exec", "--help"]),
               githubVersion: run("/usr/local/bin/gh", ["--version"]),
               githubHelp: run("/usr/local/bin/gh", ["--help"]),
               softwareInvocation: requireAgentInvocation(software, "structured-software")
             }));
           }).catch(error => {console.error(error); process.exitCode = 1;});`,
        ),
      ),
    );

    expect(runtimeTools.uid).toBe(1000);
    expect(runtimeTools.home).toBe("/home/node");
    expect(runtimeTools.architecture).toBe("x64");
    expect(runtimeTools.codexVersion).toBe("codex-cli 0.159.2");
    expect(runtimeTools.codexCloudHelp).toContain("--env");
    expect(runtimeTools.codexCloudHelp).toContain("--branch");
    expect(runtimeTools.githubVersion).toMatch(/^gh version 2\.91\.0\b/u);
    expect(runtimeTools.githubHelp).toContain("Manage pull requests");
    expect(runtimeTools.softwareInvocation).toEqual({
      input: "software-task-snapshot",
      completion: "github-pr",
    });
    await testInfo.attach("coordinator-runtime-tools-receipt", {
      body: JSON.stringify({ image, network: "none", ...runtimeTools }),
      contentType: "application/json",
    });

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

    // Both automatic runner admission and explicit HTTP admission must start paused.
    expect(await control(containers[0], "GET")).toMatchObject({
      draining: true,
      ready: true,
      activeAttempts: 0,
    });
    expect((await fetch(`${first}/dispatch`, { method: "POST" })).status).toBe(503);

    const fingerprint = await docker(
      "run",
      "--rm",
      "--network",
      "none",
      image,
      "node",
      "src/deployment/image-check.ts",
      "fingerprint",
    );

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    await docker(
      "run",
      "--rm",
      "--network",
      "none",
      "--mount",
      `type=volume,source=${volume},target=/var/lib/factory,readonly`,
      image,
      "node",
      "src/deployment/image-check.ts",
      "database",
    );
    // The checker must refuse a future/unknown schema without migrating or writing it.
    await docker(
      "exec",
      containers[0],
      "node",
      "-e",
      'const D=require("better-sqlite3");const d=new D(process.env.FACTORY_DATABASE_PATH);d.prepare("INSERT INTO schema_migrations VALUES (999, ?, ?)").run("future.sql","synthetic");d.close();',
    );
    await expect(
      docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=volume,source=${volume},target=/var/lib/factory,readonly`,
        image,
        "node",
        "src/deployment/image-check.ts",
        "database",
      ),
    ).rejects.toThrow();
    await docker(
      "exec",
      containers[0],
      "node",
      "-e",
      'const D=require("better-sqlite3");const d=new D(process.env.FACTORY_DATABASE_PATH);d.exec("DELETE FROM schema_migrations WHERE version=999");d.close();',
    );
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
    expect(await control(containers[1], "GET")).toMatchObject({
      draining: true,
      ready: true,
    });
    await docker(
      "exec",
      containers[1],
      "node",
      "-e",
      'fetch("http://127.0.0.1:3211/drain",{method:"DELETE"}).then(r=>{if(r.status!==200)process.exit(1)})',
    );
    await expect
      .poll(async () => {
        const response = await fetch(`${second}/tasks/${createdTaskId}`);

        return v.parse(v.object({ task: v.object({ state: v.string() }) }), await response.json())
          .task.state;
      })
      .toBe("blocked");

    await testInfo.attach("coordinator-container-receipt", {
      body: JSON.stringify({
        image,
        createdTaskId,
        migrationFingerprint: fingerprint,
        incompatibleDatabaseRefused: true,
        startupAdmissionPaused: true,
        resumedOnlyAfterVerification: true,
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
