import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { toolSchema, withRpcProcess } from "./fixtures/native-rpc.ts";
import { withLocalAgentEnvironment } from "../../src/worker/local-agent-command.ts";
import { prepareQaArtifactDirectory } from "../../src/worker/qa-artifacts.ts";

const mcpCli = fileURLToPath(new URL("../../node_modules/@playwright/mcp/cli.js", import.meta.url));

const baseConfig = fileURLToPath(new URL("../../tools/playwright-mcp.json", import.meta.url));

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
      <p id="clipboard">Review {{link}} for brand</p>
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

              // QA must be able to inspect what a keyboard copy actually placed on the clipboard.
              await request(
                "tools/call",
                {
                  name: "browser_evaluate",
                  arguments: {
                    function:
                      "() => { const range = document.createRange(); range.selectNodeContents(document.getElementById('clipboard')); getSelection().removeAllRanges(); getSelection().addRange(range); }",
                  },
                },
                toolSchema,
              );

              const copy = await request(
                "tools/call",
                { name: "browser_press_key", arguments: { key: "ControlOrMeta+c" } },
                toolSchema,
              );

              expect(copy.isError, JSON.stringify(copy.content)).not.toBe(true);

              const clipboard = await request(
                "tools/call",
                {
                  name: "browser_evaluate",
                  arguments: { function: "async () => navigator.clipboard.readText()" },
                },
                toolSchema,
              );

              expect(clipboard.isError, JSON.stringify(clipboard.content)).not.toBe(true);
              expect(JSON.stringify(clipboard.content)).toContain("Review {{link}} for brand");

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
                  clipboardReadAfterKeyboardCopy: true,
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

        const har = v.parse(
          v.object({
            log: v.object({
              entries: v.array(v.object({ request: v.object({ url: v.string() }) })),
            }),
          }),
          JSON.parse(await readFile(join(artifacts, "internal/network.har"), "utf8")),
        );

        expect(
          har.log.entries.some(
            (entry) => entry.request.url === `http://127.0.0.1:${address.port}/audio`,
          ),
        ).toBe(true);
        await testInfo.attach("native-browser-network-flush-receipt", {
          body: JSON.stringify({
            explicitBrowserClose: true,
            capturedRequests: har.log.entries.length,
            syntheticAudioRequestCaptured: true,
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
