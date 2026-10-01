import { resolve } from "node:path";
import * as v from "valibot";
import { CONVERSATION_BODY_BYTES } from "../payload-limits.ts";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { executeConversationResume } from "./local-conversation-runner.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const id = v.pipe(v.string(), v.regex(UUID));

const nonempty = v.pipe(v.string(), v.nonEmpty());

export const remoteConversationBootstrapSchema = v.strictObject({
  coordinatorUrl: nonempty,
  conversationId: id,
  claimId: id,
  bearerToken: nonempty,
  bucket: nonempty,
  region: nonempty,
  runRoot: v.optional(nonempty),
});

const workSchema = v.strictObject({
  conversationId: id,
  claimId: id,
  threadId: id,
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  agentName: nonempty,
  configSnapshot: nonempty,
  snapshot: v.strictObject({
    key: nonempty,
    relativePath: nonempty,
    sha256: nonempty,
    bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  }),
  message: nonempty,
});

export type RemoteConversationBootstrap = v.InferOutput<typeof remoteConversationBootstrapSchema>;

/** The bootstrap is transport-only; the coordinator supplies all executable work. */
export async function runRemoteConversationWorker(
  input: RemoteConversationBootstrap,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const bootstrap = v.parse(remoteConversationBootstrapSchema, input);
  const base = new URL(bootstrap.coordinatorUrl);

  if (
    (base.protocol !== "https:" &&
      !(
        base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
      )) ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash
  ) {
    throw new Error("Invalid coordinator URL");
  }

  const claimUrl = `${base.toString().replace(/\/$/u, "")}/conversations/${bootstrap.conversationId}/claims/${bootstrap.claimId}`;
  const headers = { authorization: `Bearer ${bootstrap.bearerToken}` };

  try {
    const response = await fetch(claimUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Coordinator did not provide the claimed conversation");
    }

    const work = v.parse(
      workSchema,
      JSON.parse(await boundedBody(response, CONVERSATION_BODY_BYTES)),
    );

    if (work.conversationId !== bootstrap.conversationId || work.claimId !== bootstrap.claimId) {
      throw new Error("Coordinator returned a different claim");
    }

    if (!work.snapshot.key.startsWith(`sessions/${work.conversationId}/v${work.version}/`)) {
      throw new Error("Coordinator returned a snapshot for a different conversation or generation");
    }

    const runEnvironment = { ...environment };

    if (bootstrap.runRoot) {
      runEnvironment.FACTORY_AGENT_RUN_ROOT = resolve(bootstrap.runRoot);
    }

    const { snapshot, reply } = await executeConversationResume(
      work,
      new S3SessionStore(bootstrap.bucket, bootstrap.region),
      runEnvironment,
    );

    await post(`${claimUrl}/complete`, headers, JSON.stringify({ snapshot, reply }));
  } catch {
    try {
      await post(`${claimUrl}/blocked`, headers, "{}");
    } catch {
      // Preserve the original failure, without leaking HTTP response bodies or secrets.
    }

    throw new Error("Remote conversation worker failed");
  }
}

async function post(url: string, headers: { authorization: string }, body: string): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });

  await response.body?.cancel();

  if (!response.ok) {
    throw new Error("Coordinator rejected conversation update");
  }
}

async function boundedBody(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();

  if (!reader) {
    throw new Error("Coordinator returned no work order");
  }

  const parts: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      // Stream reads must be sequential to enforce the size limit.
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      size += value.byteLength;

      if (size > limit) {
        throw new Error("Coordinator work order exceeds limit");
      }

      parts.push(value);
    }

    return Buffer.concat(parts).toString("utf8");
  } finally {
    reader.releaseLock();
    await response.body?.cancel();
  }
}
