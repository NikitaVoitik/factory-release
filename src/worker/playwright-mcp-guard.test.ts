import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const GUARD_PATH = fileURLToPath(new URL("playwright-mcp-guard.ts", import.meta.url));

// Mirrors how Playwright 1.64's browser_run_code_unsafe builds and runs a snippet.
const PRELUDE = `
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { guardQaBrowserCode } from ${JSON.stringify(GUARD_PATH)};
guardQaBrowserCode((message) => process.stderr.write(message));
const end = { done: false, error: null, isDone() { return this.done; }, reject(error) { this.done = true; this.error = error; } };
const page = new EventEmitter();
const context = { page, __end__: end };
vm.createContext(context);
`;

async function run(body: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `${PRELUDE}\n${body}`], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  await once(child, "exit");

  return { code: child.exitCode, stdout, stderr };
}

describe("guardQaBrowserCode", () => {
  it("returns a throw from a snippet's event handler to its call and keeps the server alive", async () => {
    const result = await run(`
      const snippet = vm.runInContext("(async (page) => { page.on('websocket', () => notDefined(new URL('wss://signaling.test/room'))); })", context);
      await snippet(page);
      setImmediate(() => page.emit("websocket"));
      setTimeout(() => console.log(JSON.stringify({ rejected: end.done, message: end.error?.message })), 50);
    `);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      rejected: true,
      message: "notDefined is not defined",
    });
    expect(result.stderr).toContain("the browser server keeps running");
  });

  it("keeps the server alive when a handler throws after its call finished", async () => {
    const result = await run(`
      const snippet = vm.runInContext("(async (page) => { page.on('websocket', () => { throw new Error('late handler'); }); })", context);
      await snippet(page);
      end.done = true;
      setImmediate(() => page.emit("websocket"));
      setTimeout(() => console.log("alive"), 50);
    `);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("alive");
    expect(result.stderr).toContain("late handler");
  });

  it("gives snippets the standard globals and leaves other contexts alone", async () => {
    const result = await run(`
      const plain = {};
      vm.createContext(plain);
      console.log(JSON.stringify({
        snippet: vm.runInContext("[typeof URL, typeof setTimeout, typeof TextEncoder, typeof console]", context),
        plain: "URL" in plain,
      }));
    `);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      snippet: ["function", "function", "function", "object"],
      plain: false,
    });
  });

  it("still exits on errors that do not come from QA's code", async () => {
    const result = await run(`setImmediate(() => { throw new Error("factory bug"); });`);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("factory bug");
    expect(result.stderr).not.toContain("keeps running");
  });
});
