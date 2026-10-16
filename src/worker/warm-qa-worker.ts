import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { qaWorkerEnvironment } from "../dispatcher/local-qa-process-launcher.ts";
import { CodexAuthWriteBack } from "../codex-auth-sync.ts";
import { CONVERSATION_BODY_BYTES } from "../payload-limits.ts";
import { requireReusableWorkerId } from "../reusable-worker-id.ts";
import {
  QA_SESSION_RESULT_SCHEMA,
  QA_SESSION_WORK_SCHEMA,
  type QaSessionResult,
  type QaSessionWork,
} from "./qa-session-work.ts";
import type { WorkerBootstrapMailbox } from "./ssm-bootstrap.ts";

const HTTP_TIMEOUT_MS = 30_000;

const MAILBOX_POLL_MS = 2_000;

type QaSessionCallback =
  | { readonly workerId: string; readonly bootId: string; readonly bootstrapVersion?: number }
  | QaSessionResult
  | Record<string, never>;

/** A byte bound shared by HTTP transport, child stdin and the result pipe. */
export async function readQaSessionPayload(
  chunks: AsyncIterable<Uint8Array | string>,
): Promise<string> {
  const buffers: Buffer[] = [];
  let bytes = 0;

  for await (const chunk of chunks) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;

    if (bytes > CONVERSATION_BODY_BYTES) {
      throw new Error("QA session payload exceeds its transport bound");
    }

    buffers.push(buffer);
  }

  return Buffer.concat(buffers).toString("utf8");
}

export async function runWarmQaWorker({
  workerId,
  coordinatorOrigin,
  mailbox,
}: {
  readonly workerId: string;
  readonly coordinatorOrigin: string;
  readonly mailbox: Pick<WorkerBootstrapMailbox, "observeWarm">;
}): Promise<void> {
  requireReusableWorkerId(workerId);
  const origin = new URL(coordinatorOrigin);

  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    origin.protocol !== "https:" ||
    origin.href !== `${origin.origin}/` ||
    origin.username ||
    origin.password ||
    process.platform === "win32"
  ) {
    throw new Error("Warm QA worker requires a verified HTTPS origin and POSIX host");
  }

  const bootId = randomUUID();
  // Baseline is the login factory_credentials.py installed for this boot.
  const codexAuth = await CodexAuthWriteBack.start();
  let consumedVersion = 0;

  // Invocation ownership is serialized. Parallel polling/execution would
  // accept another lease before the current invocation's cleanup is acknowledged.
  /* eslint-disable no-await-in-loop */
  for (;;) {
    const observation = await mailbox.observeWarm(workerId).catch(() => {
      throw new Error("Warm QA worker mailbox observation failed");
    });

    if (observation.version <= consumedVersion) {
      await wait(MAILBOX_POLL_MS);
      continue;
    }

    // Every observation advances the watermark, including inactive markers.
    // A regressed active value must never attempt to acquire a retired lease.
    consumedVersion = observation.version;

    if ("inactive" in observation) {
      await wait(MAILBOX_POLL_MS);
      continue;
    }

    // Consume before boot: any uncertain response fails the service, never replays.
    const { leaseId, bearerToken } = observation;
    const base = `${origin.origin}/qa-sessions/${encodeURIComponent(leaseId)}`;

    try {
      await post(`${base}/boot`, bearerToken, {
        workerId,
        bootId,
        bootstrapVersion: consumedVersion,
      });

      const work = v.parse(
        QA_SESSION_WORK_SCHEMA,
        JSON.parse(await request(`${base}/work`, bearerToken)),
      );

      if (work.leaseId !== leaseId) {
        throw new Error("QA session work identity does not match");
      }

      let result: QaSessionResult;

      try {
        result = await executeInvocation(work);
      } finally {
        // Codex CLI may have renewed the login during the turn. Publish it before
        // cleanup is acknowledged: the coordinator then stops this instance and
        // the next boot downloads S3 again. Advisory; it never throws.
        await codexAuth.sync();
      }

      await post(`${base}/complete`, bearerToken, result);
      await post(`${base}/cleanup`, bearerToken, { workerId, bootId });
    } catch {
      // Exactly one advisory callback; rejection/lost response cannot release
      // ownership locally. Coordinator reconciliation owns uncertain leases.
      await post(`${base}/blocked`, bearerToken, {}).catch(() => undefined);
      throw new Error("Warm QA invocation failed; lease requires reconciliation");
    }
  }
  /* eslint-enable no-await-in-loop */
}

async function post(url: string, token: string, body: QaSessionCallback): Promise<void> {
  await request(url, token, body);
}

async function request(url: string, token: string, body?: QaSessionCallback): Promise<string> {
  const options: RequestInit = {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    redirect: "error",
  };

  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);

  if (response.status !== (body === undefined ? 200 : 204)) {
    await response.body?.cancel();
    throw new Error("QA session request rejected");
  }

  if (!response.body) {
    return "";
  }

  try {
    return await readQaSessionPayload(response.body);
  } catch {
    await response.body.cancel().catch(() => undefined);
    throw new Error("QA session response could not be read");
  }
}

async function executeInvocation(work: QaSessionWork): Promise<QaSessionResult> {
  const input = JSON.stringify(work);

  if (Buffer.byteLength(input) > CONVERSATION_BODY_BYTES) {
    throw new Error("QA session work exceeds its transport bound");
  }

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./qa-session-worker-main.ts", import.meta.url))],
    {
      // QA quiescence targets this child's group, never the resident supervisor.
      detached: true,
      env: qaWorkerEnvironment(process.env),
      // fd 3 is result-only. All stdout/stderr diagnostics, including writes
      // from native subprocesses, are ignored rather than parsed or logged.
      stdio: ["pipe", "ignore", "ignore", "pipe"],
    },
  );

  const inputPipe = child.stdin;
  const resultPipe = child.stdio[3];

  if (!inputPipe || !(resultPipe instanceof Readable)) {
    child.kill("SIGKILL");
    throw new Error("QA session transport pipes are unavailable");
  }

  const completed = new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(new Error("QA session child could not start")));
    child.once("close", (code, signal) => {
      if (code === 0 && signal === null) {
        resolve();
      } else {
        reject(new Error("QA session child did not complete"));
      }
    });
    inputPipe.on("error", () => reject(new Error("QA session child input failed")));
  });

  const output = readQaSessionPayload(resultPipe);

  inputPipe.end(input);

  try {
    const [result] = await Promise.all([output, completed]);

    return v.parse(QA_SESSION_RESULT_SCHEMA, JSON.parse(result));
  } catch {
    // The owned process group can outlive its leader after a crash or invalid
    // result. Target it even when the child has already exited. Killing is not
    // a successful cleanup acknowledgement.
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // ESRCH means the group is already gone. Other failures still leave
        // the lease uncertain; never acknowledge cleanup or replay it.
      }
    }

    throw new Error("QA session child failed");
  }
}
