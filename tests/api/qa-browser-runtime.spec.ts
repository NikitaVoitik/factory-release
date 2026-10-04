import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { withLocalAgentEnvironment } from "../../src/worker/local-agent-command.ts";
import { prepareQaArtifactDirectory } from "../../src/worker/qa-artifacts.ts";

const mcpCli = fileURLToPath(new URL("../../node_modules/@playwright/mcp/cli.js", import.meta.url));

const baseConfig = fileURLToPath(new URL("../../tools/playwright-mcp.json", import.meta.url));

const responseSchema = v.object({
  id: v.optional(v.number()),
  result: v.optional(v.unknown()),
  error: v.optional(v.unknown()),
});

const toolSchema = v.object({
  isError: v.optional(v.boolean()),
  content: v.array(v.unknown()),
});

const policySchema = v.object({
  config: v.object({
    approval_policy: v.literal("never"),
    sandbox_mode: v.literal("workspace-write"),
    mcp_servers: v.object({
      playwright: v.object({ default_tools_approval_mode: v.literal("approve") }),
      control: v.object({ default_tools_approval_mode: v.literal("prompt") }),
    }),
  }),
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
async function withRpcProcess<Result>(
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

test("native QA preauthorizes only Playwright and captures a real browser screenshot from a deep session", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_QA_RUNTIME_SMOKE !== "1",
    "Requires explicit opt-in on the prepared native Linux x64 worker",
  );
  test.setTimeout(90_000);
  expect(process.platform).toBe("linux");
  expect(process.arch).toBe("x64");
  expect(process.getuid?.()).not.toBe(0);

  const root = await mkdtemp(join(process.cwd(), ".qa-browser-runtime-"));
  const home = join(root, "deep-private-session-".repeat(6), "home");
  const artifacts = join(root, "artifacts");
  let recordedAudio: Buffer | undefined;

  const server = createServer((incoming, response) => {
    if (incoming.method === "POST" && incoming.url === "/audio") {
      const chunks: Buffer[] = [];

      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => {
        recordedAudio = Buffer.concat(chunks);
        response.writeHead(204);
        response.end();
      });

      return;
    }

    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>QA readiness</title><h1>QA readiness fixture</h1>
      <button>Record synthetic microphone</button><h2>Microphone not recorded</h2>
      <script>
        document.querySelector('button').onclick = async () => {
          let stream;
          let context;
          try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            context = new AudioContext();
            await context.resume();
            const analyser = context.createAnalyser();
            context.createMediaStreamSource(stream).connect(analyser);
            const samples = new Float32Array(analyser.fftSize);
            await new Promise(resolve => {
              function inspectAudio() {
                analyser.getFloatTimeDomainData(samples);
                if (samples.some(sample => Math.abs(sample) > 0.01)) resolve();
                else requestAnimationFrame(inspectAudio);
              }
              inspectAudio();
            });
            const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
            const chunks = [];
            recorder.ondataavailable = event => {
              if (event.data.size) chunks.push(event.data);
              if (recorder.state === 'recording') recorder.stop();
            };
            await new Promise(resolve => {
              recorder.onstop = resolve;
              recorder.start(1000);
            });
            const result = await fetch('/audio', {
              method: 'POST', body: new Blob(chunks, { type: 'audio/webm' }),
            });
            if (!result.ok) throw new Error('Recording upload failed');
            document.querySelector('h2').textContent = 'Synthetic microphone recorded';
          } catch (error) {
            document.querySelector('h2').textContent = 'Microphone failed: ' + error.name;
          } finally {
            stream?.getTracks().forEach(track => track.stop());
            await context?.close();
          }
        };
      </script>`);
  });

  try {
    await mkdir(join(home, ".codex"), { recursive: true, mode: 0o700 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = v.parse(v.object({ port: v.number() }), server.address());

    const config = await prepareQaArtifactDirectory(artifacts, baseConfig);
    let temporaryDirectory: string | undefined;

    await withLocalAgentEnvironment(
      {
        ...process.env,
        CODEX_HOME: join(home, ".codex"),
        FACTORY_AGENT_ALLOW_ENV:
          "PLAYWRIGHT_MCP_BROWSER,PLAYWRIGHT_MCP_HEADLESS,PLAYWRIGHT_MCP_SANDBOX,PLAYWRIGHT_MCP_EXECUTABLE_PATH,PLAYWRIGHT_BROWSERS_PATH",
      },
      home,
      async (environment) => {
        temporaryDirectory = environment.TMPDIR;

        const policy = await withRpcProcess(
          "codex",
          [
            "-c",
            'approval_policy="never"',
            "-c",
            'sandbox_mode="workspace-write"',
            "-c",
            'mcp_servers.playwright.default_tools_approval_mode="approve"',
            "-c",
            'mcp_servers.playwright.command="node"',
            "-c",
            "mcp_servers.playwright.enabled=false",
            "-c",
            'mcp_servers.control.default_tools_approval_mode="prompt"',
            "-c",
            'mcp_servers.control.command="node"',
            "-c",
            "mcp_servers.control.enabled=false",
            "app-server",
          ],
          environment,
          home,
          async (request, notify) => {
            await request(
              "initialize",
              {
                clientInfo: { name: "factory-runtime-check", version: "1" },
              },
              v.object({}),
            );
            notify("initialized");

            return request("config/read", { includeLayers: false, cwd: home }, policySchema);
          },
        );

        await withRpcProcess(
          process.execPath,
          [mcpCli, "--config", config],
          environment,
          home,
          async (request, notify) => {
            await request(
              "initialize",
              {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "factory-browser-check", version: "1" },
              },
              v.object({}),
            );
            notify("notifications/initialized");

            try {
              const navigation = await request(
                "tools/call",
                {
                  name: "browser_navigate",
                  arguments: { url: `http://127.0.0.1:${address.port}` },
                },
                toolSchema,
              );

              expect(navigation.isError, JSON.stringify(navigation.content)).not.toBe(true);

              const snapshot = (await readdir(artifacts, { recursive: true })).find((file) =>
                file.endsWith(".yml"),
              );

              expect(snapshot).toBeDefined();
              const snapshotText = await readFile(join(artifacts, snapshot ?? ""), "utf8");

              expect(snapshotText).toContain('heading "QA readiness fixture"');

              const buttonRef = /button "Record synthetic microphone" \[ref=([^\]]+)\]/.exec(
                snapshotText,
              )?.[1];

              expect(buttonRef).toBeDefined();

              const recording = await request(
                "tools/call",
                {
                  name: "browser_click",
                  arguments: {
                    element: "Record synthetic microphone button",
                    target: buttonRef ?? "",
                  },
                },
                toolSchema,
              );

              expect(recording.isError, JSON.stringify(recording.content)).not.toBe(true);

              const completion = await request(
                "tools/call",
                {
                  name: "browser_wait_for",
                  arguments: { text: "Synthetic microphone recorded" },
                },
                toolSchema,
              );

              expect(completion.isError, JSON.stringify(completion.content)).not.toBe(true);
              expect(recordedAudio?.byteLength).toBeGreaterThan(1000);
              await testInfo.attach("native-synthetic-microphone-recording", {
                body: recordedAudio ?? Buffer.alloc(0),
                contentType: "audio/webm",
              });

              const capture = await request(
                "tools/call",
                {
                  name: "browser_take_screenshot",
                  arguments: {},
                },
                toolSchema,
              );

              expect(capture.isError, JSON.stringify(capture.content)).not.toBe(true);

              const screenshot = (await readdir(artifacts, { recursive: true })).find((file) =>
                file.endsWith(".png"),
              );

              expect(screenshot).toBeDefined();
              const bytes = await readFile(join(artifacts, screenshot ?? ""));

              expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
              await testInfo.attach("native-browser-screenshot", {
                body: bytes,
                contentType: "image/png",
              });
              await testInfo.attach("native-browser-readiness-receipt", {
                body: JSON.stringify({
                  globalApprovalPolicy: policy.config.approval_policy,
                  sandboxMode: policy.config.sandbox_mode,
                  playwrightApprovalMode:
                    policy.config.mcp_servers.playwright.default_tools_approval_mode,
                  otherServerApprovalMode:
                    policy.config.mcp_servers.control.default_tools_approval_mode,
                  navigationSucceeded: true,
                  screenshotSha256: createHash("sha256").update(bytes).digest("hex"),
                  microphoneRecordingSha256: createHash("sha256")
                    .update(recordedAudio ?? Buffer.alloc(0))
                    .digest("hex"),
                  microphoneRecordedNonSilentAudio: true,
                  runtimeUid: process.getuid?.(),
                  modelTurns: 0,
                  credentialsProvided: false,
                }),
                contentType: "application/json",
              });
            } finally {
              await request("tools/call", { name: "browser_close", arguments: {} }, toolSchema);
            }
          },
        );

        const video = (await readdir(artifacts, { recursive: true })).find((file) =>
          file.endsWith(".webm"),
        );

        expect(video).toBeDefined();

        const videoBytes = await readFile(join(artifacts, video ?? ""));

        expect(videoBytes.subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
        expect(videoBytes.length).toBeGreaterThan(4);
        await testInfo.attach("native-browser-video", {
          body: videoBytes,
          contentType: "video/webm",
        });
        await testInfo.attach("native-browser-video-receipt", {
          body: JSON.stringify({
            sha256: createHash("sha256").update(videoBytes).digest("hex"),
            bytes: videoBytes.length,
            modelTurns: 0,
            credentialsProvided: false,
          }),
          contentType: "application/json",
        });
      },
    );
    await expect(stat(temporaryDirectory ?? "")).rejects.toThrow("ENOENT");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});
