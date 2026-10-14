#!/usr/bin/env -S node --experimental-strip-types
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import * as v from "valibot";
import { DEPLOYMENT_QUERY_SCHEMA } from "../../tools/qa-deployments.ts";
import { QaDeployments } from "./qa-deployments.ts";

const RPC = v.object({
  jsonrpc: v.literal("2.0"),
  id: v.optional(v.union([v.number(), v.string(), v.null()])),
  method: v.string(),
  params: v.optional(v.unknown()),
});

// Clients may add protocol metadata such as `_meta`; only name and arguments are read.
const CALL = v.object({
  name: v.picklist(["get_active_deployment", "list_recent_deployments"]),
  arguments: v.unknown(),
});

const properties = {
  repository: { type: "string", enum: ["client", "server", "parser", "social-data-package"] },
};

const tools = [
  {
    name: "get_active_deployment",
    description:
      "Read the deployment currently serving the configured staging hostname or service. Recent successful previews are not active by default. Keys remain private in Factory.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repository"],
      properties,
    },
  },
  {
    name: "list_recent_deployments",
    description:
      "Read recent deploy history and the active deployment for the configured staging target. Factory captures a sanitized receipt, not environment variables or logs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repository"],
      properties: {
        ...properties,
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
      },
    },
  },
];

type RpcResult =
  | {
      protocolVersion: string;
      capabilities: { tools: object };
      serverInfo: { name: string; version: string };
    }
  | { tools: typeof tools }
  | { isError: boolean; content: { type: "text"; text: string }[] }
  | Record<string, never>;

type RpcReply = { jsonrpc: "2.0"; id: string | number | null } & (
  { result: RpcResult } | { error: { code: number; message: string } }
);

async function reply(value: RpcReply) {
  if (!process.stdout.write(JSON.stringify(value) + "\n")) {
    await once(process.stdout, "drain");
  }
}

async function main() {
  const root = process.env.FACTORY_QA_ARTIFACT_DIR;
  const socket = process.env.FACTORY_QA_APP_RUNTIME_SOCKET;

  if (!root || !isAbsolute(root) || !socket || !isAbsolute(socket)) {
    throw new Error("Configuration unavailable");
  }

  await mkdir(root, { recursive: true, mode: 0o700 });

  if (!(await lstat(root)).isDirectory()) {
    throw new Error("Invalid evidence root");
  }

  const diagnostics = join(root, "diagnostics");
  await mkdir(diagnostics, { recursive: true, mode: 0o700 });
  const directory = await lstat(diagnostics);

  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    throw new Error("Invalid evidence root");
  }

  const evidence = await open(
    join(diagnostics, "deployment-lookups.jsonl"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );

  const lookup = new QaDeployments(socket);

  async function frame(bytes: Buffer) {
    const parsed = v.safeParse(
      RPC,
      JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)),
    );

    if (!parsed.success) {
      await reply({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });

      return;
    }

    const message = parsed.output;

    if (message.id === undefined) {
      return;
    }

    const base = { jsonrpc: "2.0" as const, id: message.id };

    if (message.method === "initialize") {
      await reply({
        ...base,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "deployments", version: "1.0.0" },
        },
      });

      return;
    }

    if (message.method === "ping") {
      await reply({ ...base, result: {} });

      return;
    }

    if (message.method === "tools/list") {
      await reply({ ...base, result: { tools } });

      return;
    }

    if (message.method !== "tools/call") {
      await reply({ ...base, error: { code: -32601, message: "Method not found" } });

      return;
    }

    try {
      const call = v.parse(CALL, message.params);
      const args = v.parse(v.record(v.string(), v.unknown()), call.arguments);
      const query = v.parse(DEPLOYMENT_QUERY_SCHEMA, { ...args, action: call.name });
      const result = await lookup.lookup(query);
      await evidence.appendFile(JSON.stringify({ query, receipt: result }) + "\n");
      await evidence.sync();
      await reply({
        ...base,
        result: { isError: false, content: [{ type: "text", text: JSON.stringify(result) }] },
      });
    } catch (error) {
      // Record why the lookup failed so a broken tool is diagnosable from the evidence package.
      const reason = error instanceof v.ValiError ? "invalid_call" : "helper_unavailable";
      await evidence.appendFile(JSON.stringify({ error: reason }) + "\n");
      await evidence.sync();
      await reply({
        ...base,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "deployment_lookup_unavailable_or_invalid", reason }),
            },
          ],
        },
      });
    }
  }

  let pending = Buffer.alloc(0);

  try {
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk)) {
        throw new Error("Invalid transport");
      }

      pending = Buffer.concat([pending, chunk]);

      if (pending.length > 64 * 1024) {
        throw new Error("Frame limit exceeded");
      }

      while (pending.includes(10)) {
        const index = pending.indexOf(10);
        const current = pending.subarray(0, index);
        pending = pending.subarray(index + 1);

        if (current.length) {
          try {
            // eslint-disable-next-line no-await-in-loop -- Capture and acknowledge one serialized request at a time.
            await frame(current);
          } catch {
            // eslint-disable-next-line no-await-in-loop -- Invalid transport must not print private caller input.
            await reply({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" },
            });
          }
        }
      }
    }
  } finally {
    await evidence.close();
  }
}

main().catch(() => {
  process.exitCode = 1;
  process.stdin.destroy();
});
