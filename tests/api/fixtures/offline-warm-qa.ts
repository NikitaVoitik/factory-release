import { S3Client } from "@aws-sdk/client-s3";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestInfo } from "@playwright/test";
import * as v from "valibot";
import { S3SessionStore } from "../../../src/conversation/s3-session-store.ts";
import {
  WarmQaCoordinator,
  type WarmQaCoordinatorOptions,
} from "../../../src/coordinator/warm-qa-coordinator.ts";
import { Ec2WorkerControlPlane } from "../../../src/dispatcher/ec2-worker-control-plane.ts";
import { openFactoryDatabase } from "../../../src/persistence/database.ts";
import { QaSessionStore } from "../../../src/persistence/qa-session-store.ts";
import { TaskStore } from "../../../src/persistence/task-store.ts";
import { WorkerBootstrapMailbox } from "../../../src/worker/ssm-bootstrap.ts";

const execute = promisify(execFile);

const workerMain = fileURLToPath(
  new URL("../../../src/worker/reusable-worker-main.ts", import.meta.url),
);

const runnerTool = fileURLToPath(new URL("../../../tools/run-qa-worker.py", import.meta.url));

const runnerSeccomp = fileURLToPath(
  new URL("../../../tools/qa-runner-seccomp.json", import.meta.url),
);

// The production runner confinement, from the same builder the service uses.
const CONFINEMENT = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
print(json.dumps(runner.confinement_options({"uid": int(sys.argv[2]), "gid": int(sys.argv[3]),
    "runner_image": sys.argv[4], "seccomp_profile": sys.argv[5]})))
`;

const workerId = "offline-qa";

const instanceId = "i-12345678";

const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";

const credentials = { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" };

type Scenario = "success" | "wrong-version" | "child-crash" | "untrusted-tls" | "disabled-tls";

export interface OfflineWarmQaOptions {
  /** Run the supervisor in this image ID as a fresh, confined QA runner container. */
  readonly runnerImage?: string;
  /** The native agent's final message for every turn. */
  readonly codexReply?: string;
  /** Hold the native agent inside its turn until `releaseTurn()`, keeping the slot busy. */
  readonly holdTurns?: boolean;
  /** Production wiring for conversation turns waiting on the slot. */
  readonly turns?: WarmQaCoordinatorOptions["turns"];
  readonly stateChanged?: () => void;
}

interface WarmQaReceipt {
  actions: { action: string; status: number }[];
  mailboxReads: number;
  starts: number;
  stops: number;
  clears: number;
  checkpointWrites: number;
  checkpointReads: number;
  inactiveMailbox: boolean;
  workerExit: number | null;
  diagnostic: string;
}

export async function withOfflineWarmQa(
  scenario: Scenario,
  testInfo: TestInfo,
  check: (worker: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  options: OfflineWarmQaOptions = {},
): Promise<void> {
  const cleanups: (() => void | Promise<void>)[] = [];
  let worker: Awaited<ReturnType<typeof fixture>> | undefined;

  try {
    worker = await fixture(scenario, cleanups, options);
    await check(worker);
  } finally {
    try {
      const receiptPath = testInfo.outputPath("offline-warm-qa-receipt.json");

      await writeFile(
        receiptPath,
        JSON.stringify(
          {
            scenario,
            ...worker?.receipt,
            slot: worker?.slot()?.state,
            lease: worker?.lease()?.status,
          },
          null,
          2,
        ),
      );
      await testInfo.attach("offline-warm-qa-receipt", {
        path: receiptPath,
        contentType: "application/json",
      });
    } finally {
      await disposeFixture(cleanups);
    }
  }
}

async function disposeFixture(cleanups: (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];

  for (const cleanup of cleanups.toReversed()) {
    try {
      // eslint-disable-next-line no-await-in-loop -- close dependents before their backing resources
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length) {
    throw new AggregateError(errors, "Offline QA fixture cleanup failed");
  }
}

async function runnerConfinement(image: string): Promise<string[]> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (uid === undefined || gid === undefined) {
    throw new Error("The QA runner fixture requires a POSIX host");
  }

  const { stdout } = await execute("python3", [
    "-I",
    "-c",
    CONFINEMENT,
    runnerTool,
    String(uid),
    String(gid),
    image,
    runnerSeccomp,
  ]);

  return v.parse(v.array(v.string()), JSON.parse(stdout));
}

async function fixture(
  scenario: Scenario,
  cleanups: (() => void | Promise<void>)[],
  options: OfflineWarmQaOptions,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-warm-qa-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  cleanups.push(() => {
    database.$client.close();
  });

  const sessions = new QaSessionStore(database);
  const bin = join(root, "bin");
  const configRoot = join(root, "configs");
  const codexHome = join(root, "codex");
  const marker = join(root, "turns");
  const gate = options.holdTurns ? join(root, "release-turns") : "";
  const confinement = options.runnerImage ? await runnerConfinement(options.runnerImage) : [];
  // The runner image has its own Node; host paths do not exist inside it.
  const interpreter = options.runnerImage ? "/usr/bin/env node" : process.execPath;

  const receipt: WarmQaReceipt = {
    actions: [],
    mailboxReads: 0,
    starts: 0,
    stops: 0,
    clears: 0,
    checkpointWrites: 0,
    checkpointReads: 0,
    inactiveMailbox: false,
    workerExit: null,
    diagnostic: "",
  };

  await Promise.all([mkdir(bin), mkdir(configRoot), mkdir(codexHome)]);
  await writeFile(join(codexHome, "config.toml"), "");
  await writeFile(join(codexHome, "auth.json"), '{"synthetic":true}');
  const codex = join(bin, "codex");
  await writeFile(
    codex,
    `#!${interpreter}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "mcp" && args[1] === "list" && args[2] === "--json") {
  process.stdout.write("[]"); process.exit(0);
}
if (args[0] !== "exec") process.exit(9);
fs.appendFileSync(${JSON.stringify(marker)}, "turn\\n");
const gate = ${JSON.stringify(gate)};
const pause = new Int32Array(new SharedArrayBuffer(4));
while (gate && !fs.existsSync(gate)) Atomics.wait(pause, 0, 0, 20);
if (${JSON.stringify(scenario)} === "child-crash") process.exit(7);
// Continue the conversation's restored rollout, or start a new native thread.
const sessions = path.join(process.env.CODEX_HOME, "sessions/2026/09/27");
fs.mkdirSync(sessions, {recursive: true});
const existing = fs.readdirSync(sessions).find((name) => name.startsWith("rollout-"));
const session = path.join(sessions, existing ?? "rollout-2026-09-27T12-00-00-" + require("node:crypto").randomUUID() + ".jsonl");
const thread = path.basename(session, ".jsonl").slice(-36);
if (!existing) fs.writeFileSync(session, JSON.stringify({type:"session_meta",payload:{id:thread}}) + "\\n");
fs.appendFileSync(session, JSON.stringify({type:"synthetic_turn"}) + "\\n");
fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], ${JSON.stringify(options.codexReply ?? "WARM_OK")});
process.stdin.resume();
`,
  );
  await writeFile(
    join(bin, "git"),
    `#!${interpreter}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "clone") fs.mkdirSync(path.join(args[args.length - 1], ".git"), {recursive:true});
else if (args[2] === "config") process.stdout.write("https://github.com/example-org/" + path.basename(args[1]) + ".git\\n");
else if (!["reset", "clean", "fetch", "checkout"].includes(args[2])) process.exit(1);
`,
  );
  await Promise.all([chmod(codex, 0o700), chmod(join(bin, "git"), 0o700)]);
  await mkdir(join(configRoot, "qa"));
  await writeFile(
    join(configRoot, "qa/config.json"),
    JSON.stringify({
      instructions: "Synthetic offline QA only.",
      workspace: "product-qa",
      codex: {
        executable: codex,
        model: null,
        reasoningEffort: null,
        mcps: { enabled: [], disabled: [] },
        plugins: { enabled: [], disabled: [] },
      },
      invocations: {
        conversation: { input: "message", completion: "reply" },
        "structured-qa": { input: "qa-task-snapshot", completion: "qa-evidence-report" },
      },
    }),
  );
  const certPath = join(root, "server.crt");
  const keyPath = join(root, "server.key");
  await execute("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-sha256",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ]);

  let value = '{"inactive":true}';
  let version = 0;
  let leaseId: string | undefined;
  let state = "stopped";
  let child: ChildProcess | undefined;
  let exited: Promise<number | null> | undefined;
  let ready!: () => void;

  const launched = new Promise<void>((resolve) => {
    ready = resolve;
  });

  const objects = new Map<string, Buffer>();
  let origin = "";
  let endpoint = "";

  const aws = createHttpServer((request, response) => {
    void (async () => {
      const body = await text(request);
      const target = request.headers["x-amz-target"];

      if (target === "AmazonSSM.PutParameter") {
        const input = v.parse(v.object({ Value: v.string() }), JSON.parse(body));
        value = input.Value;
        version += 1;
        receipt.inactiveMailbox = value === '{"inactive":true}';

        if (receipt.inactiveMailbox) {
          receipt.clears += 1;
        } else {
          leaseId = v.parse(v.object({ leaseId: v.string() }), JSON.parse(value)).leaseId;
        }

        response.setHeader("content-type", "application/x-amz-json-1.1");
        response.end(JSON.stringify({ Version: version }));
      } else if (target === "AmazonSSM.GetParameter") {
        receipt.mailboxReads += 1;
        response.setHeader("content-type", "application/x-amz-json-1.1");
        response.end(
          JSON.stringify({
            Parameter: {
              Name: `/product/factory/workers/${workerId}/bootstrap`,
              Type: "SecureString",
              Version: scenario === "wrong-version" ? version + 1 : version,
              Value: value,
            },
          }),
        );
      } else if (request.method === "PUT") {
        objects.set(request.url?.split("?")[0] ?? "", Buffer.from(body));
        receipt.checkpointWrites += 1;
        response.writeHead(200, { etag: '"synthetic"' }).end();
      } else if (request.method === "GET") {
        const stored = objects.get(request.url?.split("?")[0] ?? "");

        if (!stored) {
          response.writeHead(404).end();

          return;
        }

        receipt.checkpointReads += 1;
        response.writeHead(200, { "content-length": stored.length }).end(stored);
      } else {
        const action = new URLSearchParams(body).get("Action");

        if (action === "StartInstances") {
          receipt.starts += 1;
          state = "running";

          const environment: NodeJS.ProcessEnv = {
            PATH: options.runnerImage
              ? `${bin}:/usr/local/bin:/usr/bin:/bin`
              : `${bin}:${process.env.PATH}`,
            HOME: root,
            CODEX_HOME: codexHome,
            AWS_REGION: "us-east-1",
            AWS_ACCESS_KEY_ID: "SYNTHETIC",
            AWS_SECRET_ACCESS_KEY: "SYNTHETIC",
            AWS_EC2_METADATA_DISABLED: "true",
            AWS_ENDPOINT_URL_SSM: endpoint,
            AWS_ENDPOINT_URL_S3: endpoint,
            FACTORY_REUSABLE_WORKER_ID: workerId,
            FACTORY_WORKER_HTTPS_ORIGIN: origin,
            FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
            FACTORY_QA_WORKSPACE_ROOT: join(root, "workspaces"),
          };

          if (scenario !== "untrusted-tls") {
            environment.NODE_EXTRA_CA_CERTS = certPath;
          }

          if (scenario === "disabled-tls") {
            environment.NODE_TLS_REJECT_UNAUTHORIZED = "0";
          }

          if (options.runnerImage) {
            // One fresh runner per boot: same path bind mount, production confinement.
            const name = `offline-qa-runner-${randomUUID()}`;
            cleanups.push(() =>
              execute("docker", ["rm", "--force", name]).then(
                () => undefined,
                () => undefined,
              ),
            );
            child = spawn(
              "docker",
              [
                "run",
                "--rm",
                "--name",
                name,
                "--workdir",
                root,
                ...confinement,
                "--mount",
                `type=bind,source=${root},target=${root}`,
                ...Object.entries(environment).flatMap(([key, setting]) => [
                  "--env",
                  `${key}=${setting ?? ""}`,
                ]),
                options.runnerImage,
                "/usr/local/bin/node",
                "/app/src/worker/reusable-worker-main.ts",
              ],
              { stdio: ["ignore", "ignore", "pipe"] },
            );
          } else {
            child = spawn(process.execPath, [workerMain], {
              cwd: root,
              env: environment,
              stdio: ["ignore", "ignore", "pipe"],
            });
          }

          child.stderr?.on("data", (chunk: Buffer) => {
            receipt.diagnostic += chunk.toString("utf8");
          });
          exited = new Promise((resolve, reject) => {
            child?.once("error", reject);
            child?.once("close", (code) => {
              receipt.workerExit = code;
              resolve(code);
            });
          });
          ready();
        } else if (action === "StopInstances") {
          receipt.stops += 1;
          state = "stopped";
        } else if (action !== "DescribeInstances") {
          throw new Error("Unexpected fake AWS action");
        }

        response.setHeader("content-type", "text/xml");
        response.end(
          action === "DescribeInstances"
            ? `<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet><item><instanceId>${instanceId}</instanceId><instanceState><name>${state}</name></instanceState></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`
            : `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><instancesSet><item><instanceId>${instanceId}</instanceId><currentState><name>${state}</name></currentState></item></instancesSet></${action}Response>`,
        );
      }
    })().catch(() => response.writeHead(500).end());
  });

  cleanups.push(async () => {
    aws.closeAllConnections();
    await new Promise<void>((resolve) => aws.close(() => resolve()));
  });
  await new Promise<void>((resolve) => aws.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), aws.address()).port}`;
  const mailbox = new WorkerBootstrapMailbox({ region: "us-east-1", endpoint, credentials });
  cleanups.push(() => mailbox.destroy());

  const control = new Ec2WorkerControlPlane(instanceId, {
    region: "us-east-1",
    endpoint,
    credentials,
  });

  cleanups.push(() => control.destroy());

  const s3 = new S3Client({ region: "us-east-1", endpoint, credentials, forcePathStyle: true });
  cleanups.push(() => s3.destroy());

  const https = createHttpsServer(
    { key: await readFile(keyPath), cert: await readFile(certPath) },
    (request, response) => {
      const action = request.url?.split("/").pop() ?? "";
      response.once("finish", () => {
        receipt.actions.push({ action, status: response.statusCode });
      });
      void coordinator
        .handle(request, response, request.url ?? "/")
        .then((handled) => {
          if (!handled) {
            response.writeHead(404).end();
          }

          return handled;
        })
        .catch(() => response.destroy());
    },
  );

  cleanups.push(async () => {
    https.closeAllConnections();
    await new Promise<void>((resolve) => https.close(() => resolve()));
  });
  await new Promise<void>((resolve) => https.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${v.parse(v.object({ port: v.number() }), https.address()).port}`;

  const coordinator = new WarmQaCoordinator({
    database,
    store: new TaskStore(database),
    objects: new S3SessionStore("offline-sessions", "us-east-1", s3),
    bucket: "offline-sessions",
    region: "us-east-1",
    workerId,
    instanceId,
    keyArn,
    origin,
    control,
    mailbox,
    agentConfigRoot: configRoot,
    idleTimeoutMs: 0,
    turns: options.turns,
    stateChanged: options.stateChanged,
  });

  cleanups.push(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
  });

  return {
    receipt,
    database,
    coordinator,
    /** Resolves once the fake EC2 has started the worker, so the slot is held. */
    launched: () => launched,
    releaseTurn: () => writeFile(gate, ""),
    slot: () => sessions.slot(workerId),
    lease: () => (leaseId ? sessions.get(leaseId) : null),
    conversation: (id: string) => sessions.conversations.get(id),
    start() {
      const settlement = coordinator.start("qa", "Synthetic offline work.");
      // Negative TLS cases leave a legitimately held invocation unsettled.
      // Observe rejections immediately, but preserve the promise for assertions.
      void settlement.catch(() => undefined);

      return settlement;
    },
    continue: (id: string) => coordinator.continue(id, "Another synthetic turn."),
    async exit() {
      await launched;

      return await exited;
    },
    async nativeTurns() {
      return await readFile(marker, "utf8").then(
        (content) => content.trim().split("\n").length,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            return 0;
          }

          throw error;
        },
      );
    },
    stopIdle: () => coordinator.reconcile(),
  };
}
