#!/usr/bin/env node
import fs from "node:fs/promises";
import net from "node:net";
import * as v from "valibot";

const MANIFEST = v.strictObject({ socket: v.string(), runId: v.string() });

const REPLY = v.object({
  ok: v.boolean(),
  error: v.optional(v.string()),
  result: v.optional(
    v.object({
      output: v.optional(v.string()),
      exitCode: v.optional(v.number()),
      jobId: v.optional(v.string()),
      stopped: v.optional(v.boolean()),
    }),
  ),
});

async function main() {
  const [flag, manifestPath, action, repository, ...args] = process.argv.slice(2);

  if (flag !== "--manifest" || !["exec", "start", "logs", "stop"].includes(action)) {
    throw new Error("Use --manifest PATH exec|start|logs|stop REPOSITORY -- COMMAND");
  }

  const manifest = v.parse(MANIFEST, JSON.parse(await fs.readFile(manifestPath, "utf8")));

  const request = {
    action: action === "exec" ? "run" : action,
    runId: manifest.runId,
    repository,
    command: ["exec", "start"].includes(action)
      ? args[0] === "--"
        ? args.slice(1)
        : args
      : undefined,
    jobId: action === "logs" ? args[0] : undefined,
  };

  const reply = await new Promise<v.InferOutput<typeof REPLY>>((resolve, reject) => {
    const socket = net.createConnection(manifest.socket);
    let input = "";
    socket.setTimeout(1200000, () => socket.destroy(new Error("Helper deadline exceeded")));
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      input += chunk.toString("utf8");

      if (input.length > 5 * 1024 * 1024) {
        socket.destroy(new Error("Helper output limit exceeded"));
      }

      if (input.includes("\n")) {
        socket.end();
        resolve(v.parse(REPLY, JSON.parse(input.split("\n", 1)[0])));
      }
    });
    socket.on("end", () => {
      if (!input.includes("\n")) {
        reject(new Error("Helper connection closed"));
      }
    });
  });

  if (!reply.ok || !reply.result) {
    throw new Error(reply.error);
  }

  if (reply.result.output !== undefined) {
    process.stdout.write(reply.result.output);
  } else {
    console.log(JSON.stringify(reply.result));
  }

  process.exitCode = reply.result.exitCode ?? 0;
}

main().catch(() => {
  console.error("QA app command failed; check the fixed profile and runtime helper");
  process.exitCode = 1;
});
