import * as v from "valibot";
import {
  remoteConversationBootstrapSchema,
  runRemoteConversationWorker,
} from "./remote-conversation-worker.ts";

const MAX_BOOTSTRAP_BYTES = 16 * 1024;

let size = 0;

const parts: Uint8Array[] = [];

try {
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;

    if (size > MAX_BOOTSTRAP_BYTES) {
      throw new Error("Bootstrap is too large");
    }

    parts.push(bytes);
  }

  await runRemoteConversationWorker(
    v.parse(remoteConversationBootstrapSchema, JSON.parse(Buffer.concat(parts).toString("utf8"))),
  );
} catch {
  // Never print work orders, reply text, HTTP errors, or bootstrap credentials.
  console.error("Remote conversation worker failed");
  process.exitCode = 1;
}
