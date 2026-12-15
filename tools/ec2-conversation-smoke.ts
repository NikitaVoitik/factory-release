// AWS CLI JSON is parsed at this boundary; consumed fields are validated below.
// oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion, typescript/no-unsafe-type-assertion
// Polling and S3 version deletion must be sequential.
// oxlint-disable eslint/no-await-in-loop
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DeleteObjectCommand, ListObjectVersionsCommand, S3Client } from "@aws-sdk/client-s3";
import {
  ConversationTurnCoordinator,
  createConversationCoordinatorServer,
} from "../src/api/conversation-turn-coordinator.ts";
import { S3SessionStore } from "../src/conversation/s3-session-store.ts";
import { openFactoryDatabase } from "../src/persistence/database.ts";
import { ConversationStore } from "../src/persistence/conversation-store.ts";
import { TaskStore } from "../src/persistence/task-store.ts";
import { LocalConversationRunner } from "../src/worker/local-conversation-runner.ts";

const REGION = "us-east-2";

// The private session bucket; the same setting the coordinator uses.
const BUCKET = process.env.FACTORY_AGENT_SESSION_BUCKET || "example-factory-sessions";

const ROLE = "factory-conversation-worker";

const REPO = fileURLToPath(new URL("../", import.meta.url));

const THREAD = "11111111-1111-4111-8111-111111111111";

const SESSION = `sessions/2026/09/27/rollout-2026-09-27T12-00-00-${THREAD}.jsonl`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const FAKE_CODEX = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", part => prompt += part);
process.stdin.on("end", () => {
  if (args[0] !== "exec" || args.includes("--ephemeral")) { process.exitCode = 3; return; }
  const session = path.join(process.env.CODEX_HOME, ${JSON.stringify(SESSION)});
  const resume = args[1] === "resume";
  fs.mkdirSync(path.dirname(session), { recursive: true });
  if (resume) {
    if (!args.includes(${JSON.stringify(THREAD)}) || !fs.readFileSync(session, "utf8").includes("first-turn")) {
      process.exitCode = 4; return;
    }
    fs.appendFileSync(session, JSON.stringify({type:"event_msg",payload:{message:"second-turn"}}) + "\\n");
  } else {
    fs.writeFileSync(session, JSON.stringify({type:"session_meta",payload:{id:${JSON.stringify(THREAD)},cwd:process.cwd()}}) +
      "\\n" + JSON.stringify({type:"event_msg",payload:{message:"first-turn"}}) + "\\n");
  }
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], resume ? "SECOND_TURN_OK" : "FIRST_TURN_OK");
});
`;

type Json = Record<string, unknown>;

// The opt-in smoke runs serially; cancellation applies only to work, not cleanup.
let workSignal: AbortSignal | undefined;

// Never include child stdout/stderr in errors: responses can contain private data.
async function command(
  executable: string,
  args: string[],
  input?: string | Buffer,
  timeout = 60_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const signal = workSignal;

  if (signal?.aborted) {
    throw new Error("EC2 smoke interrupted");
  }

  const child = spawn(executable, args, { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
  const abort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });

  if (signal?.aborted) {
    abort();
  }

  const parts: Buffer[] = [];
  let bytes = 0;
  child.stdout.on("data", (part: Buffer) => {
    bytes += part.length;

    if (bytes > 2 * 1024 * 1024) {
      child.kill("SIGKILL");
    } else {
      parts.push(part);
    }
  });
  child.stderr.resume();
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    if (code !== 0 || bytes > 2 * 1024 * 1024) {
      throw new Error(`${executable} failed`);
    }

    return Buffer.concat(parts).toString("utf8");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function object(raw: string): Json {
  const value: unknown = JSON.parse(raw);

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Unexpected AWS response");
  }

  return value as Json;
}

function field(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new Error("Missing AWS field");
  }

  return value;
}

function entries(value: unknown): Json[] {
  if (!Array.isArray(value)) {
    throw new Error("Missing AWS array");
  }

  return value as Json[];
}

function aws(args: string[], timeout = 60_000): Promise<string> {
  return command("aws", [...args, "--region", REGION, "--output", "json"], undefined, timeout, {
    ...process.env,
    AWS_PROFILE: process.env.AWS_PROFILE || "default",
    AWS_PAGER: "",
  });
}

async function waitFor(
  check: () => Promise<boolean>,
  timeout: number,
  stopAt = Number.POSITIVE_INFINITY,
): Promise<void> {
  const deadline = Math.min(Date.now() + timeout, stopAt);

  while (Date.now() < deadline) {
    if (workSignal?.aborted) {
      throw new Error("EC2 smoke interrupted");
    }

    if (await check()) {
      return;
    }

    await delay(5_000, undefined, workSignal ? { signal: workSignal } : undefined);
  }

  throw new Error("Timed out waiting for EC2");
}

async function deleteSessions(client: S3Client, prefix: string): Promise<boolean> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;

  for (;;) {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: BUCKET,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    );

    for (const version of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
      if (!version.Key?.startsWith(prefix) || !version.VersionId) {
        throw new Error("Unexpected S3 version");
      }

      await client.send(
        new DeleteObjectCommand({
          Bucket: BUCKET,
          Key: version.Key,
          VersionId: version.VersionId,
        }),
      );
    }

    if (!page.IsTruncated) {
      break;
    }

    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;

    if (!keyMarker) {
      throw new Error("Missing S3 pagination marker");
    }
  }

  const remaining = await client.send(
    new ListObjectVersionsCommand({ Bucket: BUCKET, Prefix: prefix }),
  );

  return !(remaining.Versions?.length || remaining.DeleteMarkers?.length);
}

export async function runEc2ConversationSmoke() {
  if (process.env.FACTORY_EC2_CONVERSATION_SMOKE !== "1") {
    throw new Error("EC2 smoke requires explicit opt-in");
  }

  if (workSignal) {
    throw new Error("Only one EC2 smoke may run in this process");
  }

  const previousProfile = process.env.AWS_PROFILE;
  process.env.AWS_PROFILE = previousProfile || "default";
  const root = await mkdtemp(join(tmpdir(), "factory-ec2-smoke-"));
  const id = `factory-smoke-${randomUUID()}`;

  // ExpiresAt is a manual recovery hint, not an automatic deletion policy.
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();

  const tag = (resource: string) =>
    `ResourceType=${resource},Tags=[{Key=Name,Value=${id}},{Key=SmokeId,Value=${id}},{Key=ExpiresAt,Value=${expiresAt}},{Key=Purpose,Value=synthetic-conversation-smoke}]`;

  const client = new S3Client({ region: REGION });
  const database = openFactoryDatabase(join(root, "factory.sqlite"));
  const store = new ConversationStore(database);

  const coordinator = new ConversationTurnCoordinator(
    store,
    new S3SessionStore(BUCKET, REGION, client),
  );

  const server = createConversationCoordinatorServer(new TaskStore(database), coordinator);
  let instanceId: string | undefined;
  let volumeId: string | undefined;
  let sgId: string | undefined;
  let conversationId: string | undefined;
  let sshChild: ReturnType<typeof spawn> | undefined;
  let interrupted = false;
  const workController = new AbortController();

  const interrupt = () => {
    interrupted = true;
    workController.abort();
    sshChild?.kill();
  };

  workSignal = workController.signal;
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let failed = false;
  let proof = false;
  let roleProof = false;
  let instanceTerminated = false;
  let rootVolumeDeleted = false;
  let volumeObserved = false;
  let temporarySecurityGroupDeleted = false;
  let temporaryKeyPairDeleted = false;
  let sessionObjectsDeleted = false;
  let stage = "local-first-turn";
  let launchAttempted = false;
  let keyImportAttempted = false;
  let groupCreateAttempted = false;
  const discoveredInstanceIds = new Set<string>();
  const discoveredGroupIds = new Set<string>();
  let accountId: string | undefined;
  let amiId: string | undefined;
  let initialSha256: string | undefined;
  let initialThreadId: string | undefined;
  let finalSha256: string | undefined;
  let finalVersion: number | undefined;
  let sameThread = false;
  const startedAt = new Date().toISOString();
  let workDeadline = Number.POSITIVE_INFINITY;

  const workTimeout = (limit: number) => {
    if (workController.signal.aborted) {
      throw new Error("EC2 smoke interrupted");
    }

    const remaining = Math.min(limit, workDeadline - Date.now());

    if (remaining <= 0) {
      throw new Error("EC2 worker deadline reached before cleanup");
    }

    return remaining;
  };

  const observeRootVolume = async () => {
    if (!volumeId) {
      return false;
    }

    const volumes = entries(
      object(
        await aws(["ec2", "describe-volumes", "--filters", `Name=volume-id,Values=${volumeId}`]),
      ).Volumes,
    );

    return volumes.some((volume) => volume.VolumeId === volumeId);
  };

  try {
    const home = join(root, "codex-home");
    const bin = join(root, "bin");
    const agents = join(root, "agents");
    await mkdir(home);
    await mkdir(bin);
    await mkdir(agents);
    await writeFile(join(bin, "codex"), FAKE_CODEX, { mode: 0o700 });
    await writeFile(
      join(agents, "synthetic.json"),
      JSON.stringify({
        instructions: "Synthetic conversation continuity only.",
        codex: {
          executable: "codex",
          model: null,
          reasoningEffort: null,
          mcps: { enabled: [], disabled: [] },
          plugins: { enabled: [], disabled: [] },
        },
        workspace: "scratch",
        invocations: { conversation: { input: "message", completion: "reply" } },
      }),
    );

    const runner = new LocalConversationRunner(store, new S3SessionStore(BUCKET, REGION, client), {
      HOME: root,
      CODEX_HOME: home,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FACTORY_AGENT_CONFIG_ROOT: agents,
      FACTORY_AGENT_RUN_ROOT: join(root, "runs"),
      AWS_PROFILE: process.env.AWS_PROFILE || "default",
    });

    const first = await runner.start("synthetic", "Remember the synthetic first turn");
    conversationId = first.conversationId;

    if (first.reply !== "FIRST_TURN_OK" || store.get(conversationId)?.threadId !== THREAD) {
      throw new Error("Synthetic first turn failed");
    }

    initialSha256 = store.get(conversationId)?.snapshot.sha256;
    initialThreadId = store.get(conversationId)?.threadId;
    stage = "AWS-preflight";
    accountId = field(object(await aws(["sts", "get-caller-identity"])).Account);

    const vpc = field(
      entries(
        object(await aws(["ec2", "describe-vpcs", "--filters", "Name=isDefault,Values=true"])).Vpcs,
      )[0]?.VpcId,
    );

    const subnet = field(
      entries(
        object(
          await aws([
            "ec2",
            "describe-subnets",
            "--filters",
            `Name=vpc-id,Values=${vpc}`,
            "Name=map-public-ip-on-launch,Values=true",
          ]),
        ).Subnets,
      )[0]?.SubnetId,
    );

    const parameter = object(
      await aws([
        "ssm",
        "get-parameter",
        "--name",
        "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
      ]),
    ).Parameter as Json;

    const ami = field(parameter?.Value);
    amiId = ami;

    const ip = (
      await command("curl", ["-fsS", "--max-time", "10", "https://checkip.amazonaws.com"])
    ).trim();

    if (
      !/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(ip) ||
      ip.split(".").some((octet) => Number(octet) > 255)
    ) {
      throw new Error("Invalid egress IPv4");
    }

    stage = "network-provisioning";
    const privateKey = join(root, "ssh");
    await command("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", privateKey]);
    await chmod(privateKey, 0o600);
    keyImportAttempted = true;
    await aws([
      "ec2",
      "import-key-pair",
      "--key-name",
      id,
      "--public-key-material",
      `fileb://${privateKey}.pub`,
      "--tag-specifications",
      tag("key-pair"),
    ]);
    groupCreateAttempted = true;
    sgId = field(
      object(
        await aws([
          "ec2",
          "create-security-group",
          "--group-name",
          id,
          "--description",
          "Disposable synthetic conversation smoke",
          "--vpc-id",
          vpc,
          "--tag-specifications",
          tag("security-group"),
        ]),
      ).GroupId,
    );
    await aws([
      "ec2",
      "authorize-security-group-ingress",
      "--group-id",
      sgId,
      "--protocol",
      "tcp",
      "--port",
      "22",
      "--cidr",
      `${ip}/32`,
    ]);

    const userData = `#!/bin/bash
shutdown -h +20
set -eu
dnf install -y nodejs22 nodejs22-npm gcc-c++ make python3
npm install -g pnpm@11.0.0
echo "FACTORY_SMOKE_HOST_KEY $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256 | awk '{print $2}')" > /dev/console
echo FACTORY_SMOKE_READY > /dev/console
`;

    stage = "instance-launch";
    launchAttempted = true;

    const launch = object(
      await aws([
        "ec2",
        "run-instances",
        "--client-token",
        id,
        "--image-id",
        ami,
        "--instance-type",
        "t3.small",
        "--subnet-id",
        subnet,
        "--security-group-ids",
        sgId,
        "--key-name",
        id,
        "--iam-instance-profile",
        `Name=${ROLE}`,
        "--metadata-options",
        "HttpTokens=required,HttpEndpoint=enabled",
        "--instance-initiated-shutdown-behavior",
        "terminate",
        "--block-device-mappings",
        JSON.stringify([
          {
            DeviceName: "/dev/xvda",
            Ebs: { VolumeSize: 12, VolumeType: "gp3", Encrypted: true, DeleteOnTermination: true },
          },
        ]),
        "--user-data",
        userData,
        "--tag-specifications",
        tag("instance"),
        tag("volume"),
        "--count",
        "1",
      ]),
    );

    const launched = entries(launch.Instances)[0];
    instanceId = field(launched?.InstanceId);

    const launchMappings = Array.isArray(launched.BlockDeviceMappings)
      ? entries(launched.BlockDeviceMappings)
      : [];

    const launchedVolume = (launchMappings[0]?.Ebs as Json | undefined)?.VolumeId;

    if (typeof launchedVolume === "string") {
      volumeId = launchedVolume;
    }

    workDeadline = Date.now() + 15 * 60_000;
    const launchedId = instanceId;
    await aws(["ec2", "wait", "instance-running", "--instance-ids", instanceId], 5 * 60_000);

    const reservation = entries(
      object(await aws(["ec2", "describe-instances", "--instance-ids", instanceId])).Reservations,
    )[0];

    const instance = entries(reservation?.Instances)[0];
    const publicIp = field(instance?.PublicIpAddress);
    volumeId = field((entries(instance?.BlockDeviceMappings)[0]?.Ebs as Json)?.VolumeId);
    await waitFor(
      async () => {
        volumeObserved = await observeRootVolume();

        return volumeObserved;
      },
      2 * 60_000,
      workDeadline,
    );
    stage = "host-key-verification";
    let fingerprint = "";
    await waitFor(
      async () => {
        const output = object(
          await aws(["ec2", "get-console-output", "--instance-id", launchedId, "--latest"]),
        ).Output;

        const text = typeof output === "string" ? output : "";
        fingerprint = /FACTORY_SMOKE_HOST_KEY (SHA256:[A-Za-z0-9+/]+)/u.exec(text)?.[1] ?? "";

        return !!fingerprint && text.includes("FACTORY_SMOKE_READY");
      },
      10 * 60_000,
      workDeadline,
    );

    const scan = await command(
      "ssh-keyscan",
      ["-T", "10", "-t", "ed25519", publicIp],
      undefined,
      20_000,
    );

    const hostKey = scan.split("\n").find((line) => line.startsWith(`${publicIp} ssh-ed25519 `));

    if (!hostKey) {
      throw new Error("SSH host key missing");
    }

    const scanned = await command("ssh-keygen", ["-lf", "-", "-E", "sha256"], `${hostKey}\n`);

    if (!scanned.includes(` ${fingerprint} `)) {
      throw new Error("SSH host key mismatch");
    }

    const knownHosts = join(root, "known_hosts");
    await writeFile(knownHosts, `${hostKey}\n`, { mode: 0o600 });

    const sshEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      LANG: process.env.LANG,
      TERM: process.env.TERM,
    };

    const sshArgs = [
      "-F",
      "/dev/null",
      "-i",
      privateKey,
      "-o",
      `UserKnownHostsFile=${knownHosts}`,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
      "-o",
      "ForwardAgent=no",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=20",
    ];

    const remote = (script: string, input?: string | Buffer, timeout?: number) =>
      command("ssh", [...sshArgs, `ec2-user@${publicIp}`, script], input, timeout, sshEnv);

    stage = "worker-readiness";
    await waitFor(
      async () => {
        try {
          await remote("true", undefined, 25_000);

          return true;
        } catch {
          return false;
        }
      },
      3 * 60_000,
      workDeadline,
    );
    await remote(`T=$(curl -fsS --max-time 5 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token) &&
test "$(curl -fsS --max-time 5 -H "X-aws-ec2-metadata-token: $T" http://169.254.169.254/latest/meta-data/iam/security-credentials/)" = '${ROLE}' &&
test "$(curl -fsS --max-time 5 -H "X-aws-ec2-metadata-token: $T" http://169.254.169.254/latest/meta-data/instance-id)" = '${instanceId}' &&
test -z "$AWS_ACCESS_KEY_ID" && test -z "$AWS_PROFILE"`);
    roleProof = true;
    stage = "worker-transfer";
    const archive = join(root, "factory.tar");
    await command("tar", [
      "-cf",
      archive,
      "-C",
      REPO,
      "src",
      "package.json",
      "pnpm-lock.yaml",
      "-C",
      root,
      "bin",
    ]);
    await remote(
      "mkdir -p ~/factory && tar -xf - -C ~/factory && chmod 700 ~/factory/bin/codex",
      await readFile(archive),
      workTimeout(2 * 60_000),
    );
    await remote(
      "cd ~/factory && pnpm install --prod --frozen-lockfile --ignore-scripts",
      undefined,
      workTimeout(5 * 60_000),
    );
    stage = "remote-turn";
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Coordinator has no port");
    }

    const claim = coordinator.begin(conversationId, "Continue the synthetic thread");
    // A fixed remote port is private to this disposable VM. It is never exposed by its SG.
    const port = 18765;

    const bootstrap = JSON.stringify({
      coordinatorUrl: `http://127.0.0.1:${port}`,
      conversationId,
      claimId: claim.claimId,
      bearerToken: claim.bearerToken,
      bucket: BUCKET,
      region: REGION,
      runRoot: "/home/ec2-user/factory-runs",
    });

    sshChild = spawn(
      "ssh",
      [
        ...sshArgs,
        "-o",
        "ExitOnForwardFailure=yes",
        "-R",
        `127.0.0.1:${port}:127.0.0.1:${address.port}`,
        `ec2-user@${publicIp}`,
        'cd ~/factory && PATH="$HOME/factory/bin:$PATH" node src/worker/remote-conversation-worker-main.ts',
      ],
      { stdio: ["pipe", "ignore", "ignore"], env: sshEnv },
    );
    sshChild.stdin?.on("error", () => undefined);
    sshChild.stdin?.end(bootstrap);
    const worker = sshChild;
    const exitCode = await commandExit(worker, workTimeout(5 * 60_000));
    sshChild = undefined;
    const reply = coordinator.takeResult(claim.claimId);
    const final = store.get(conversationId);
    proof =
      exitCode === 0 &&
      reply === "SECOND_TURN_OK" &&
      final?.status === "idle" &&
      final.version === 2 &&
      final.threadId === THREAD &&
      final.snapshot.key.startsWith(`sessions/${conversationId}/v2/`);

    if (!proof || !final) {
      throw new Error("Remote turn did not commit verified v2");
    }

    finalSha256 = final.snapshot.sha256;
    finalVersion = final.version;
    sameThread = final.threadId === initialThreadId;
  } catch {
    failed = true;
  } finally {
    workSignal = undefined;
    sshChild?.kill("SIGKILL");

    if (server.listening) {
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } catch {
        failed = true;
      }
    }

    try {
      database.$client.close();
    } catch {
      failed = true;
    }

    // A lost RunInstances response must not be mistaken for no instance.
    // The idempotency token and the tag provide two independent lookup
    // paths; wait for EC2's eventual visibility before deciding what to
    // terminate. An unresolved lookup is a cleanup failure, not success.
    const instanceIds = new Set<string>(instanceId ? [instanceId] : []);

    try {
      const discoverInstances = async () => {
        for (const filter of [`Name=tag:SmokeId,Values=${id}`, `Name=client-token,Values=${id}`]) {
          const reservations = entries(
            object(await aws(["ec2", "describe-instances", "--filters", filter])).Reservations,
          );

          for (const instance of reservations.flatMap((reservation) =>
            entries(reservation.Instances),
          )) {
            const discovered = field(instance.InstanceId);
            instanceIds.add(discovered);
            discoveredInstanceIds.add(discovered);
            instanceId ??= discovered;

            const mappings = Array.isArray(instance.BlockDeviceMappings)
              ? entries(instance.BlockDeviceMappings)
              : [];

            const rootVolume = (mappings[0]?.Ebs as Json | undefined)?.VolumeId;

            if (typeof rootVolume === "string") {
              volumeId = rootVolume;
            }
          }
        }

        return instanceIds.size > 0;
      };

      if (launchAttempted && instanceIds.size === 0) {
        await waitFor(discoverInstances, 3 * 60_000);
      } else {
        await discoverInstances();
      }

      if (instanceIds.size > 1) {
        failed = true;
      }
    } catch {
      failed = true;
    }

    // AWS may have accepted TerminateInstances even when its response was
    // lost. Inspect the state rather than trusting only the original call.
    try {
      for (const target of instanceIds) {
        const describe = () =>
          aws(["ec2", "describe-instances", "--instance-ids", target]).then(
            (raw) => entries(entries(object(raw).Reservations)[0]?.Instances)[0],
          );

        const current = await describe();

        const mappings = Array.isArray(current?.BlockDeviceMappings)
          ? entries(current.BlockDeviceMappings)
          : [];

        const rootVolume = (mappings[0]?.Ebs as Json | undefined)?.VolumeId;

        if (typeof rootVolume === "string") {
          volumeId = rootVolume;
        }

        if (!volumeObserved && volumeId) {
          try {
            volumeObserved = await observeRootVolume();
          } catch {
            failed = true;
          }
        }

        if (field((current?.State as Json)?.Name) !== "terminated") {
          try {
            await aws(["ec2", "terminate-instances", "--instance-ids", target]);
          } catch {
            // An accepted termination can lose its response; the state
            // waiter below decides whether cleanup actually succeeded.
          }
        }

        await waitFor(async () => {
          const latest = await describe();

          return field((latest?.State as Json)?.Name) === "terminated";
        }, 8 * 60_000);
      }

      instanceTerminated = instanceIds.size > 0 || !launchAttempted;
    } catch {
      failed = true;
    }

    try {
      if (!launchAttempted) {
        rootVolumeDeleted = true;
      } else if (instanceTerminated && volumeObserved) {
        // An empty query before the volume was ever seen is not proof that
        // it was deleted. Require three separated confirmations after a
        // positive observation and termination.
        let consecutiveAbsences = 0;

        await waitFor(async () => {
          const tagged = entries(
            object(
              await aws(["ec2", "describe-volumes", "--filters", `Name=tag:SmokeId,Values=${id}`]),
            ).Volumes,
          );

          const stillPresent = await observeRootVolume();
          consecutiveAbsences = tagged.length === 0 && !stillPresent ? consecutiveAbsences + 1 : 0;

          return consecutiveAbsences >= 3;
        }, 5 * 60_000);
        rootVolumeDeleted = true;
      }
    } catch {
      failed = true;
    }

    const groupIds = new Set<string>(sgId ? [sgId] : []);

    try {
      const discoverGroups = async () => {
        for (const filter of [`Name=tag:SmokeId,Values=${id}`, `Name=group-name,Values=${id}`]) {
          const groups = entries(
            object(await aws(["ec2", "describe-security-groups", "--filters", filter]))
              .SecurityGroups,
          );

          for (const group of groups) {
            const discovered = field(group.GroupId);
            groupIds.add(discovered);
            discoveredGroupIds.add(discovered);
            sgId ??= discovered;
          }
        }

        return groupIds.size > 0;
      };

      if (groupCreateAttempted && groupIds.size === 0) {
        await waitFor(discoverGroups, 3 * 60_000);
      } else {
        await discoverGroups();
      }

      if (groupIds.size > 1) {
        failed = true;
      }

      for (const groupId of groupIds) {
        // EC2 reports the instance terminated before its network interface
        // has necessarily been released; wait on that actual boundary.
        try {
          await waitFor(async () => {
            const interfaces = entries(
              object(
                await aws([
                  "ec2",
                  "describe-network-interfaces",
                  "--filters",
                  `Name=group-id,Values=${groupId}`,
                ]),
              ).NetworkInterfaces,
            );

            return interfaces.length === 0;
          }, 3 * 60_000);
        } catch {
          failed = true;
        }

        // Always attempt deletion. If the instance still owns an ENI, AWS
        // safely rejects it; the remaining tagged SG is then reported.
        try {
          await aws(["ec2", "delete-security-group", "--group-id", groupId]);
        } catch {
          // Reconcile the actual AWS state below, including a lost response.
        }
      }

      const remaining = entries(
        object(
          await aws([
            "ec2",
            "describe-security-groups",
            "--filters",
            `Name=group-name,Values=${id}`,
          ]),
        ).SecurityGroups,
      );

      temporarySecurityGroupDeleted =
        remaining.length === 0 && (groupIds.size > 0 || !groupCreateAttempted);
    } catch {
      failed = true;
    }

    try {
      const keyNames = new Set<string>();

      const discoverKeys = async () => {
        for (const filter of [`Name=tag:SmokeId,Values=${id}`, `Name=key-name,Values=${id}`]) {
          const keys = entries(
            object(await aws(["ec2", "describe-key-pairs", "--filters", filter])).KeyPairs,
          );

          for (const key of keys) {
            keyNames.add(field(key.KeyName));
          }
        }

        return keyNames.size > 0;
      };

      if (keyImportAttempted) {
        await waitFor(discoverKeys, 3 * 60_000);
      }

      if (keyNames.size > 1) {
        failed = true;
      }

      for (const keyName of keyNames) {
        await aws(["ec2", "delete-key-pair", "--key-name", keyName]);
      }

      temporaryKeyPairDeleted =
        entries(
          object(
            await aws(["ec2", "describe-key-pairs", "--filters", `Name=key-name,Values=${id}`]),
          ).KeyPairs,
        ).length === 0 &&
        (keyNames.size > 0 || !keyImportAttempted);
    } catch {
      failed = true;
    }

    try {
      if (!conversationId) {
        try {
          const runs = await readdir(join(root, "runs", "conversations"), {
            withFileTypes: true,
          });

          const candidates = runs
            .filter((run) => run.isDirectory() && UUID.test(run.name))
            .map((run) => run.name);

          if (candidates.length > 1) {
            failed = true;
          } else {
            conversationId = candidates[0];
          }
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            failed = true;
          }
        }
      }

      if (conversationId) {
        sessionObjectsDeleted = await deleteSessions(client, `sessions/${conversationId}/`);
      } else {
        // A session upload cannot precede the creation of its private run
        // directory; without that directory no synthetic object exists.
        sessionObjectsDeleted = true;
      }
    } catch {
      failed = true;
    }

    client.destroy();

    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      failed = true;
    }

    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);

    if (previousProfile === undefined) {
      delete process.env.AWS_PROFILE;
    } else {
      process.env.AWS_PROFILE = previousProfile;
    }
  }

  if (
    interrupted ||
    failed ||
    !proof ||
    !roleProof ||
    !instanceTerminated ||
    !rootVolumeDeleted ||
    !temporarySecurityGroupDeleted ||
    !temporaryKeyPairDeleted ||
    !sessionObjectsDeleted
  ) {
    throw new Error(
      `EC2 smoke failed at ${stage} or cleanup incomplete; SmokeId=${id} region=${REGION} account=${accountId ?? "unknown"} conversation=${conversationId ?? "none"} instance=${instanceId ?? "none"} discoveredInstances=${[...discoveredInstanceIds].join(",") || "none"} securityGroup=${sgId ?? "none"} discoveredGroups=${[...discoveredGroupIds].join(",") || "none"} rootVolume=${volumeId ?? "unknown"} volumeObserved=${volumeObserved} terminated=${instanceTerminated} volumeDeleted=${rootVolumeDeleted} securityGroupDeleted=${temporarySecurityGroupDeleted} keyPairDeleted=${temporaryKeyPairDeleted} sessionObjectsDeleted=${sessionObjectsDeleted}`,
    );
  }

  return {
    sameThread,
    generation: finalVersion,
    workerUsedInstanceRole: roleProof,
    instanceTerminated,
    rootVolumeDeleted,
    temporarySecurityGroupDeleted,
    temporaryKeyPairDeleted,
    sessionObjectsDeleted,
    smokeId: id,
    accountId,
    region: REGION,
    amiId,
    instanceId,
    initialSha256,
    finalSha256,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

async function commandExit(
  child: ReturnType<typeof spawn>,
  timeout: number,
): Promise<number | null> {
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);

  try {
    return await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
}
