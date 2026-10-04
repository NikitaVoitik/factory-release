import { createWriteStream } from "node:fs";
import * as v from "valibot";
import { CONVERSATION_BODY_BYTES } from "../payload-limits.ts";
import { QA_SESSION_RESULT_SCHEMA, QA_SESSION_WORK_SCHEMA } from "./qa-session-work.ts";
import { readQaSessionPayload } from "./warm-qa-worker.ts";

try {
  const work = v.parse(
    QA_SESSION_WORK_SCHEMA,
    JSON.parse(await readQaSessionPayload(process.stdin)),
  );

  const { executeQaSessionWork } = await import("./qa-session-executor.ts");
  const result = v.parse(QA_SESSION_RESULT_SCHEMA, await executeQaSessionWork(work));
  const output = JSON.stringify(result);

  if (Buffer.byteLength(output) > CONVERSATION_BODY_BYTES) {
    throw new Error("QA session result exceeds its transport bound");
  }

  // The supervisor provides a result-only fd 3, separate from discarded
  // stdout/stderr. Native subprocess diagnostics cannot corrupt this channel.
  const resultPipe = createWriteStream("", { fd: 3 });

  await new Promise<void>((resolve, reject) => {
    resultPipe.on("error", () => reject(new Error("QA session result pipe failed")));
    resultPipe.end(output, (error?: Error | null) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
} catch {
  console.error("QA session invocation failed");
  process.exitCode = 1;
}
