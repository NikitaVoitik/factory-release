import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect } from "@playwright/test";
import * as v from "valibot";

const responseSchema = v.object({
  id: v.optional(v.number()),
  result: v.optional(v.unknown()),
  error: v.optional(v.unknown()),
});

export const toolSchema = v.object({
  isError: v.optional(v.boolean()),
  content: v.array(v.unknown()),
});

type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

type RpcResponse = v.InferOutput<typeof responseSchema>;

type RpcRequest = <Schema extends v.GenericSchema>(
  method: string,
  params: { readonly [key: string]: JsonValue },
  schema: Schema,
) => Promise<v.InferOutput<Schema>>;

/** Exercise native stdio JSON-RPC directly; no model, SDK shim or auth cache. */
export async function withRpcProcess<Result>(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  workspace: string,
  run: (request: RpcRequest, notify: (method: string) => void) => Promise<Result>,
): Promise<Result> {
  const child = spawn(executable, args, {
    env: environment,
    cwd: workspace,
    stdio: ["pipe", "pipe", "ignore"],
  });

  const lines = createInterface({ input: child.stdout });

  const pending = new Map<
    number,
    { resolve: (response: RpcResponse) => void; reject: (error: Error) => void }
  >();

  let sequence = 0;

  const rejectPending = () => {
    for (const waiting of pending.values()) {
      waiting.reject(new Error("Native RPC process failed"));
    }
  };

  child.on("error", rejectPending);
  child.on("exit", rejectPending);
  child.stdin.on("error", rejectPending);
  lines.on("line", (line) => {
    try {
      const parsed = v.parse(responseSchema, JSON.parse(line));

      if (parsed.id !== undefined) {
        pending.get(parsed.id)?.resolve(parsed);
      }
    } catch {
      rejectPending();
    }
  });

  async function request<Schema extends v.GenericSchema>(
    method: string,
    params: { readonly [key: string]: JsonValue },
    schema: Schema,
  ): Promise<v.InferOutput<Schema>> {
    const id = ++sequence;
    let timer: NodeJS.Timeout | undefined;

    try {
      const response = await new Promise<RpcResponse>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Native RPC request timed out")), 30_000);
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

      expect(response.error).toBeUndefined();

      return v.parse(schema, response.result);
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  try {
    return await run(request, (method) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`);
    });
  } finally {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill("SIGTERM");

    const force = setTimeout(() => child.kill("SIGKILL"), 2_000);

    try {
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, "exit");
      }
    } finally {
      clearTimeout(force);
    }
  }
}
