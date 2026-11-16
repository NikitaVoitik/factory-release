import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { withOfflineWarmQa } from "./fixtures/offline-warm-qa.ts";

// The QA worker runs the coordinator image as a fresh runner container per boot.
// These checks use the candidate image and the production confinement from
// tools/run-qa-worker.py. Only AWS, the coordinator transport, Codex and Git
// are simulated in the warm session case; the sandbox checks are real.

const execute = promisify(execFile);

const runnerTool = fileURLToPath(new URL("../../tools/run-qa-worker.py", import.meta.url));

const seccomp = fileURLToPath(new URL("../../tools/qa-runner-seccomp.json", import.meta.url));

const RECEIPT = v.object({
  ok: v.boolean(),
  checks: v.array(v.string()),
  failed: v.optional(v.string()),
});

const ALL_CHECKS = [
  "nonroot-without-privileges",
  "seccomp-denies-privileged-syscalls",
  "no-docker-socket",
  "process-and-source-tools",
  "dev-shm",
  "browser-settings",
  "codex-workspace-sandbox",
  "qa-mcp-servers-start",
  "sandboxed-chromium-video",
];

const enabled = process.env.FACTORY_QA_RUNNER_SMOKE === "1";

async function imageId(): Promise<string> {
  const image = process.env.FACTORY_CONTAINER_IMAGE;

  if (!image) {
    throw new Error("Set FACTORY_CONTAINER_IMAGE to the image being verified");
  }

  const { stdout } = await execute("docker", ["image", "inspect", "--format", "{{.Id}}", image]);

  return stdout.trim();
}

/** The exact self-check argv run-qa-worker.py check would execute. */
async function checkCommand(): Promise<string[]> {
  const { stdout } = await execute("python3", [
    "-I",
    "-c",
    `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("runner", sys.argv[1])
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
config = {"uid": 1001, "gid": 1001, "runner_image": sys.argv[2], "seccomp_profile": sys.argv[3]}
print(json.dumps(runner.runner_docker_command(config, "/unused",
    [runner.CONTAINER_TOOL_BIN + "/node", runner.CONTAINER_CHECK], check=True)))
`,
    runnerTool,
    await imageId(),
    seccomp,
  ]);

  const argv = v.parse(v.array(v.string()), JSON.parse(stdout));

  expect(argv[0]).toBe("/usr/bin/docker");

  return argv.slice(1);
}

async function selfCheck(argv: string[]) {
  const result = await execute("docker", argv, { timeout: 300_000 }).then(
    ({ stdout }) => stdout,
    (error: { stdout?: string }) => error.stdout ?? "",
  );

  return v.parse(RECEIPT, JSON.parse(result.trim().split("\n").at(-1) ?? "{}"));
}

function replaceOption(argv: string[], name: string, from: RegExp, value: string): string[] {
  const index = argv.findIndex((item, position) => argv[position - 1] === name && from.test(item));
  expect(index).toBeGreaterThan(0);

  return argv.with(index, value);
}

test.describe("QA runner container", () => {
  test.skip(!enabled, "Requires FACTORY_QA_RUNNER_SMOKE=1 and a Linux amd64 candidate image");
  test.describe.configure({ timeout: 10 * 60_000 });

  test("a fresh runner proves both sandboxes under production confinement", async ({
    request: _request,
  }, testInfo) => {
    const receipt = await selfCheck(await checkCommand());
    await testInfo.attach("qa-runner-check", {
      body: JSON.stringify(receipt, null, 2),
      contentType: "application/json",
    });
    expect(receipt).toEqual({ ok: true, checks: ALL_CHECKS });
  });

  test("the self-check fails closed under weaker confinement", async ({
    request: _request,
  }, testInfo) => {
    const production = await checkCommand();
    const seccompIndex = production.findIndex((item) => item.startsWith("seccomp="));

    const reviewed = v.parse(
      v.looseObject({ syscalls: v.array(v.unknown()) }),
      JSON.parse(await readFile(seccomp, "utf8")),
    );

    const looser = testInfo.outputPath("looser-seccomp.json");

    await writeFile(
      looser,
      JSON.stringify({
        ...reviewed,
        syscalls: [
          ...reviewed.syscalls,
          { names: ["setns", "keyctl", "perf_event_open"], action: "SCMP_ACT_ALLOW" },
        ],
      }),
    );

    const { stdout: securityOptions } = await execute("docker", [
      "info",
      "--format",
      "{{json .SecurityOptions}}",
    ]);

    const variants: [string, string[], string][] = [
      [
        "unconfined seccomp",
        replaceOption(production, "--security-opt", /^seccomp=/u, "seccomp=unconfined"),
        "nonroot-without-privileges",
      ],
      [
        "root",
        replaceOption(production, "--user", /^\d+:\d+$/u, "0:0"),
        "nonroot-without-privileges",
      ],
      [
        "extra capability",
        production.toSpliced(production.indexOf("--tmpfs"), 0, "--cap-add", "SYS_ADMIN"),
        "nonroot-without-privileges",
      ],
      [
        "Docker socket",
        production.toSpliced(
          production.indexOf("--tmpfs"),
          0,
          "--mount",
          "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
        ),
        "no-docker-socket",
      ],
      [
        "looser seccomp",
        production.with(seccompIndex, `seccomp=${looser}`),
        "seccomp-denies-privileged-syscalls",
      ],
      [
        "privilege escalation",
        production.toSpliced(production.indexOf("no-new-privileges") - 1, 2),
        "nonroot-without-privileges",
      ],
      ["small /dev/shm", replaceOption(production, "--shm-size", /^2g$/u, "64m"), "dev-shm"],
      // Docker's default profile denies bwrap's namespaces; Docker Desktop's default is unconfined.
      [
        "Docker default seccomp",
        production.toSpliced(seccompIndex - 1, 2),
        securityOptions.includes("profile=unconfined")
          ? "nonroot-without-privileges"
          : "codex-workspace-sandbox",
      ],
    ];

    const results: Record<string, v.InferOutput<typeof RECEIPT>> = {};

    for (const [name, argv, failed] of variants) {
      // eslint-disable-next-line no-await-in-loop -- one runner at a time, like the service
      const receipt = await selfCheck(argv);
      results[name] = receipt;
      expect(receipt.ok, name).toBe(false);
      expect(receipt.failed, name).toBe(failed);
    }

    await testInfo.attach("qa-runner-weaker-confinement", {
      body: JSON.stringify(results, null, 2),
      contentType: "application/json",
    });
  });

  test("warm QA sessions run in one fresh confined runner and stop after verified cleanup", async ({
    request: _request,
  }, testInfo) => {
    const image = await imageId();

    await withOfflineWarmQa(
      "success",
      testInfo,
      async (worker) => {
        const first = await worker.start();
        expect(worker.lease()?.status).toBe("completed");
        expect(worker.slot()?.state).toBe("idle");

        const second = await worker.continue(first.conversationId);
        expect(second).toEqual(first);
        expect(worker.lease()?.status).toBe("completed");
        expect(worker.conversation(first.conversationId)?.version).toBe(2);
        expect(await worker.nativeTurns()).toBe(2);
        expect(worker.receipt.starts).toBe(1);
        expect(worker.receipt.actions).toEqual(
          [1, 2].flatMap(() => [
            { action: "boot", status: 204 },
            { action: "work", status: 200 },
            { action: "complete", status: 204 },
            { action: "cleanup", status: 204 },
          ]),
        );

        await worker.stopIdle();
        expect(worker.receipt.stops).toBe(1);
        expect(worker.slot()?.state).toBe("stopped");
      },
      { runnerImage: image },
    );
  });
});
