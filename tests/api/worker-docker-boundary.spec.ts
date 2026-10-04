import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

async function command(program: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute(program, args, { timeout: 120_000 });

  return stdout.trim();
}

const docker = (...args: string[]) => command("docker", ...args);

test("runtime packaging refuses absent Codex package executables and starts the installed host without credentials", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_RUNTIME_PACKAGING_SMOKE !== "1",
    "Requires an opted-in Linux amd64 Docker image",
  );
  test.setTimeout(5 * 60_000);
  const image = process.env.FACTORY_CONTAINER_IMAGE;

  if (!image) {
    throw new Error("Set FACTORY_CONTAINER_IMAGE to the image being verified");
  }

  const receipt = await docker(
    "run",
    "--rm",
    "--platform",
    "linux/amd64",
    "--network",
    "none",
    "--user",
    "0:0",
    "--mount",
    `type=bind,source=${resolvePath("tools/run-qa-worker.py")},target=/runner.py,readonly`,
    "--entrypoint",
    "python3",
    image,
    "-c",
    `
import importlib.util, json, os, pathlib, pwd, shutil, subprocess, tempfile
spec = importlib.util.spec_from_file_location("runner", "/runner.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
# /tmp is writable; the actual preflight must validate every ancestor.
with tempfile.TemporaryDirectory(prefix="packaging-", dir="/opt") as root:
    root = pathlib.Path(root)
    root.chmod(0o755)
    runtime_source = root / "runtime.env"
    runtime_source.write_text("FACTORY_GUIDANCE_S3_BUCKET=synthetic-guidance\\nFACTORY_GUIDANCE_S3_REGION=us-east-1\\n")
    runtime_source.chmod(0o600)
    assert runner.env_data(runtime_source, runner.RUNTIME_KEYS) == {
        "FACTORY_GUIDANCE_S3_BUCKET": "synthetic-guidance",
        "FACTORY_GUIDANCE_S3_REGION": "us-east-1",
    }
    tools = root / "bin"
    tools.mkdir(mode=0o755)
    for name in ("node", "gh", "codex", "codex-code-mode-host"):
        shutil.copyfile(shutil.which(name), root / name)
        (root / name).chmod(0o755)
        (tools / name).symlink_to(root / name)
    shutil.copyfile("/usr/local/codex-package.json", root / "codex-package.json")
    for directory in ("codex-resources", "codex-path"):
        (root / directory).mkdir(mode=0o755)
    for member in ("codex-resources/bwrap", "codex-path/rg"):
        shutil.copyfile("/usr/local/" + member, root / member)
        (root / member).chmod(0o755)
    refused = []
    for member in ("bin/codex-code-mode-host", "codex-resources/bwrap", "codex-path/rg"):
        path = root / member
        retained = path.with_name(path.name + ".retained")
        path.rename(retained)
        try:
            runner.runtime_tools(tools)
        except FileNotFoundError:
            refused.append(member)
        else:
            raise AssertionError("preflight accepted missing executable: " + member)
        finally:
            retained.rename(path)
    host = pathlib.Path("/usr/local/bin/codex-code-mode-host")
    runner.runtime_tools(tools)
    info = host.stat()
    assert info.st_uid == 0 and info.st_gid == 0 and info.st_mode & 0o777 == 0o755
    header = host.read_bytes()[:20]
    assert header[:4] == b"\\x7fELF" and int.from_bytes(header[18:20], "little") == 62
    home = root / "home"
    home.mkdir(mode=0o700)
    runtime = pwd.getpwnam("node")
    assert runtime.pw_uid != 0
    os.chown(home, runtime.pw_uid, runtime.pw_gid)
    assert list(home.iterdir()) == []
    env = {"HOME": str(home), "CODEX_HOME": str(home), "PATH": str(tools)+":/usr/bin:/bin"}
    help_result = subprocess.run([str(tools / host.name), "--help"], env=env,
        capture_output=True, text=True, check=True, timeout=20,
        user=runtime.pw_uid, group=runtime.pw_gid, extra_groups=[])
    assert "--listen" in help_result.stdout
    startup = subprocess.run([str(tools / host.name), "--listen", "stdio"], env=env,
        input=b"", capture_output=True, check=True, timeout=20,
        user=runtime.pw_uid, group=runtime.pw_gid, extra_groups=[])
    assert startup.stdout == b""
    print(json.dumps({"missingExecutablesRefused": refused, "rootManaged0755": True,
        "guidanceSourceAccepted": True,
        "runtimeUid": runtime.pw_uid, "nonrootStartup": True,
        "elfMachine": "x86_64", "stdioStartupExit": startup.returncode,
        "emptyPrivateHomeAtStartup": True, "network": "none", "help": help_result.stdout,
        "homeEntriesAfterStartup": [str(p.relative_to(home)) for p in home.rglob("*")]}))
`,
  );

  const result: unknown = JSON.parse(receipt);
  expect(result).toMatchObject({
    missingExecutablesRefused: [
      "bin/codex-code-mode-host",
      "codex-resources/bwrap",
      "codex-path/rg",
    ],
    rootManaged0755: true,
    guidanceSourceAccepted: true,
    nonrootStartup: true,
    elfMachine: "x86_64",
    stdioStartupExit: 0,
    emptyPrivateHomeAtStartup: true,
    network: "none",
  });
  await testInfo.attach("runtime-packaging-receipt", {
    body: receipt,
    contentType: "application/json",
  });
});

function privateHostAddress(): string {
  const address = Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(
      (entry) =>
        entry.family === "IPv4" &&
        !entry.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(entry.address),
    )?.address;

  if (!address) {
    throw new Error("Docker boundary proof requires a host RFC1918 IPv4 interface");
  }

  return address;
}

async function availablePort(host = "127.0.0.1"): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();

  if (!address || !(address instanceof Object)) {
    throw new Error("No ephemeral TCP port");
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));

  return address.port;
}

const probeReceipt = v.object({
  managementUnreachable: v.boolean(),
  deploymentUnreachable: v.boolean(),
  untrustedError: v.string(),
  wrongHostnameError: v.string(),
  managementRoute: v.number(),
  dispatchRoute: v.number(),
  unauthenticated: v.number(),
  wrongCredential: v.number(),
  callback: v.number(),
});

// Executed by Node inside another container on the test bridge. Only DNS lookup
// is mapped; Node still verifies the certificate chain and hostname normally.
const probe = `
  const https = await import("node:https");
  const fs = await import("node:fs");
  const gateway = process.env.PRIVATE_HOST;
  const port = Number(process.env.WORKER_PORT);
  const ca = fs.readFileSync("/certs/ca.pem");
  const path = "/tasks/synthetic-task/software-attempts/synthetic-attempt/failed";
  function request(hostname, trusted, route, method, token) {
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname, port, path: route, method,
        lookup: (_hostname, options, done) =>
          options.all ? done(null, [{address: gateway, family: 4}]) : done(null, gateway, 4),
        ca: trusted ? ca : undefined,
        headers: token ? { authorization: "Bearer " + token } : undefined
      }, response => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
  }
  async function rejectionCode(promise) {
    try { await promise; return "no-error"; } catch (error) { return error.code ?? "unknown-error"; }
  }
  const localOnly = async port => {
    try {
      await fetch("http://" + gateway + ":" + port + "/tasks/synthetic-task", {
        signal: AbortSignal.timeout(2000)
      });
      return false;
    } catch { return true; }
  };
  process.stdout.write(JSON.stringify({
    managementUnreachable: await localOnly(process.env.MANAGEMENT_PORT),
    deploymentUnreachable: await localOnly(3211),
    untrustedError: await rejectionCode(request("worker.factory.test", false, path, "POST", "synthetic-secret")),
    wrongHostnameError: await rejectionCode(request("wrong.factory.test", true, path, "POST", "synthetic-secret")),
    managementRoute: await request("worker.factory.test", true, "/tasks/synthetic-task", "GET"),
    dispatchRoute: await request("worker.factory.test", true, "/dispatch", "POST", "synthetic-secret"),
    unauthenticated: await request("worker.factory.test", true, path, "POST"),
    wrongCredential: await request("worker.factory.test", true, path, "POST", "not-the-secret"),
    callback: await request("worker.factory.test", true, path, "POST", "synthetic-secret")
  }));
`;

test("Docker bridge publishes only the CA-verified worker callback on the private host interface", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_CONTAINER_SMOKE !== "1",
    "Requires an opted-in Linux Docker daemon",
  );
  test.setTimeout(5 * 60_000);

  const id = randomUUID();
  const network = `factory-worker-boundary-${id}`;
  const container = `factory-worker-boundary-${id}`;
  const image = process.env.FACTORY_CONTAINER_IMAGE ?? `factory-worker-boundary:${id}`;
  const builtHere = !process.env.FACTORY_CONTAINER_IMAGE;
  const root = await mkdtemp(join(tmpdir(), "factory-worker-boundary-"));
  const ca = join(root, "ca.pem");
  const caKey = join(root, "ca.key");
  const key = join(root, "server.key");
  const cert = join(root, "server.pem");
  const csr = join(root, "server.csr");
  const extension = join(root, "server.ext");
  let networkCreated = false;
  let imageBuilt = false;
  const cleanupErrors: string[] = [];

  try {
    if (builtHere) {
      await docker("build", "--platform", "linux/amd64", "-t", image, ".");
      imageBuilt = true;
    }

    await command(
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=Factory synthetic test CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      caKey,
      "-out",
      ca,
    );
    await command(
      "openssl",
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=worker.factory.test",
      "-keyout",
      key,
      "-out",
      csr,
    );
    await writeFile(
      extension,
      "subjectAltName=DNS:worker.factory.test\nbasicConstraints=CA:FALSE\n",
    );
    await command(
      "openssl",
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      ca,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-days",
      "1",
      "-out",
      cert,
      "-extfile",
      extension,
    );
    // One-day synthetic key inside a private, disposable host directory.
    await chmod(root, 0o755);
    await chmod(key, 0o644);
    await docker("network", "create", "--driver", "bridge", network);
    networkCreated = true;

    const privateHost = privateHostAddress();
    const managementPort = await availablePort();
    const workerPort = await availablePort(privateHost);
    await docker(
      "run",
      "-d",
      "--name",
      container,
      "--network",
      network,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--mount",
      `type=bind,source=${root},target=/certs,readonly`,
      "-e",
      "FACTORY_HOST=0.0.0.0",
      "-e",
      "FACTORY_DEPLOY_PORT=3211",
      "-e",
      "FACTORY_WORKER_HTTPS_HOST=0.0.0.0",
      "-e",
      "FACTORY_WORKER_HTTPS_PORT=3212",
      "-e",
      "FACTORY_WORKER_TLS_CERT_PATH=/certs/server.pem",
      "-e",
      "FACTORY_WORKER_TLS_KEY_PATH=/certs/server.key",
      "-p",
      `127.0.0.1:${managementPort}:3210`,
      "-p",
      `${privateHost}:${workerPort}:3212`,
      image,
    );

    const state = await docker(
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.ExitCode}}",
      container,
    );

    expect(state).toBe("running 0");
    const managementBinding = await docker("port", container, "3210/tcp");
    const workerBinding = await docker("port", container, "3212/tcp");
    expect(managementBinding).toBe(`127.0.0.1:${managementPort}`);
    expect(workerBinding).toBe(`${privateHost}:${workerPort}`);

    await expect
      .poll(async () => {
        try {
          return (await fetch(`http://127.0.0.1:${managementPort}/tasks/absent`)).status;
        } catch {
          return 0;
        }
      })
      .toBe(404);

    await docker(
      "exec",
      container,
      "node",
      "--input-type=module",
      "-e",
      `import {openFactoryDatabase} from "/app/src/persistence/database.ts";
       import {TaskStore} from "/app/src/persistence/task-store.ts";
       import {digestAttemptCredential} from "/app/src/attempt-credential.ts";
       const db=openFactoryDatabase("/var/lib/factory/factory.sqlite");
       const store=new TaskStore(db);
       store.createTask("synthetic-task", {source:"cli",title:"Synthetic Docker callback",
         description:"No user data",complexity:"S",taskTypes:[]});
       const claim=store.claimNext();
       if (!claim || !store.startClaim(claim.id,claim.claimId,"synthetic-attempt",
          claim.taskVersion,digestAttemptCredential("synthetic-secret")).accepted)
         throw new Error("Could not start synthetic attempt");
       db.$client.close();`,
    );

    const response = await docker(
      "run",
      "--rm",
      "--network",
      network,
      "--mount",
      `type=bind,source=${root},target=/certs,readonly`,
      "-e",
      `PRIVATE_HOST=${privateHost}`,
      "-e",
      `WORKER_PORT=${workerPort}`,
      "-e",
      `MANAGEMENT_PORT=${managementPort}`,
      "--entrypoint",
      "node",
      image,
      "--input-type=module",
      "-e",
      probe,
    );

    const result = v.parse(probeReceipt, JSON.parse(response));

    expect(result).toEqual({
      managementUnreachable: true,
      deploymentUnreachable: true,
      untrustedError: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      wrongHostnameError: "ERR_TLS_CERT_ALTNAME_INVALID",
      managementRoute: 404,
      dispatchRoute: 404,
      unauthenticated: 401,
      wrongCredential: 401,
      callback: 200,
    });
    const task = await fetch(`http://127.0.0.1:${managementPort}/tasks/synthetic-task`);
    expect(task.status).toBe(200);
    await expect(task.json()).resolves.toMatchObject({ task: { activeAttempt: null } });
    await testInfo.attach("worker-docker-boundary-receipt", {
      body: JSON.stringify({ privateHostPublished: true, ...result, persisted: true }),
      contentType: "application/json",
    });
  } finally {
    await docker("rm", "-f", container).catch(() => undefined);

    if (networkCreated) {
      await docker("network", "rm", network).catch(() =>
        cleanupErrors.push(`Could not remove Docker network ${network}`),
      );
    }

    if (imageBuilt) {
      await docker("image", "rm", image).catch(() =>
        cleanupErrors.push(`Could not remove Docker image ${image}`),
      );
    }

    await rm(root, { recursive: true, force: true });

    if (cleanupErrors.length > 0) {
      await testInfo.attach("worker-docker-cleanup-errors", {
        body: JSON.stringify(cleanupErrors),
        contentType: "application/json",
      });
    }
  }

  expect(cleanupErrors).toEqual([]);
});
