import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { promisify } from "node:util";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import * as v from "valibot";
import type { SoftwareWorkerProcessInput } from "../../src/dispatcher/local-software-process-launcher.ts";
import { SOFTWARE_REPOSITORIES } from "../../src/tasks/repositories.ts";

const WORKER = fileURLToPath(new URL("../../src/worker/software-worker-main.ts", import.meta.url));

const git = promisify(execFile);

const PROOF_SCHEMA = v.object({
  ownDirectoryOnly: v.boolean(),
  inheritedMarker: v.boolean(),
  repositories: v.array(
    v.object({
      name: v.picklist(SOFTWARE_REPOSITORIES),
      branch: v.string(),
      head: v.string(),
    }),
  ),
});

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const args = process.argv.slice(2);
const workspace = args[args.indexOf("--cd") + 1];
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", part => prompt += part);
process.stdin.on("end", () => {
  const job = prompt.includes("Title: job A") ? "A" : "B";
  const siblings = fs.readdirSync(path.dirname(workspace));
  fs.writeFileSync(path.join(process.env.FACTORY_TEST_PROOF_DIR, job + ".json"), JSON.stringify({
    ownDirectoryOnly: siblings.length === 1 && siblings[0] === path.basename(workspace),
    inheritedMarker: fs.existsSync(path.join(workspace, "job-A-only")),
    repositories: ${JSON.stringify(SOFTWARE_REPOSITORIES)}.map(name => {
      const read = (...args) => execFileSync("git", ["-C", path.join(workspace, name), ...args], {encoding:"utf8"}).trim();
      return {name, branch:read("branch", "--show-current"), head:read("rev-parse", "HEAD")};
    }),
  }));
  fs.writeFileSync(path.join(workspace, "job-" + job + "-only"), "synthetic");
  process.exitCode = 9;
});
`;

function workerInput(
  title: string,
  url: string,
  softwareBranch?: string,
): SoftwareWorkerProcessInput {
  return {
    request: {
      softwareBranch,
      attemptId: `synthetic-${title.replaceAll(" ", "-")}`,
      claim: {
        id: "synthetic-queue",
        taskId: "synthetic-task",
        workType: "software",
        status: "claimed",
        claimId: "synthetic-claim",
        createdAt: "2026-01-01T00:00:00Z",
        claimedAt: "2026-01-01T00:00:00Z",
        consumedAt: null,
        taskVersion: 1,
      },
      task: {
        id: "synthetic-task",
        source: "cli",
        sourceId: null,
        externalId: null,
        title,
        summary: null,
        description: "Exercise workspace isolation without a model or GitHub.",
        complexity: "S",
        taskTypes: [],
        pullRequests: [],
        state: "implementing",
        version: 1,
        queueEntry: null,
        activeAttempt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    },
    authorization: { bearerToken: "synthetic-worker-token" },
    resultUrls: {
      failed: `${url}/failed`,
      prepped: `${url}/prepped`,
      publication: `${url}/publication`,
    },
  };
}

async function runWorker(
  input: SoftwareWorkerProcessInput,
  environment: NodeJS.ProcessEnv,
): Promise<{ readonly code: number | null; readonly stderr: string }> {
  const child = spawn(process.execPath, [WORKER], {
    env: environment,
    stdio: ["pipe", "ignore", "pipe"],
  });

  const stderr: Buffer[] = [];
  child.stderr.on("data", (part: Buffer) => stderr.push(part));
  child.stdin.end(JSON.stringify(input));

  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      resolve({ code, stderr: Buffer.concat(stderr).toString("utf8") }),
    );
  });
}

// Failure matrix: reserved branch missing from untouched repos, existing source
// history replaced by main, reservation renamed, private workspace state leaked.
for (const scenario of ["new-work", "legacy-reservation"] as const) {
  test(`consecutive structured software workers preserve branches and clean workspaces for ${scenario}`, async ({
    request: _request,
  }, testInfo) => {
    const root = await mkdtemp(join(tmpdir(), "factory-software-workspace-e2e-"));
    const remotes = join(root, "remotes");
    const seed = join(root, "seed");
    const bare = join(root, "bare.git");
    const serverBare = join(root, "server.git");
    const reservedBranch = "factory/already-reserved";
    const config = join(root, "config");
    const workspaces = join(root, "workspaces");
    const proof = join(root, "proof");

    const received: {
      readonly url: string;
      readonly tokenValid: boolean;
      readonly checkoutStillPresent: boolean;
    }[] = [];

    let cleanedAfterA = false;
    let cleanedAfterB = false;
    let firstProof: v.InferOutput<typeof PROOF_SCHEMA> | null = null;
    let secondProof: v.InferOutput<typeof PROOF_SCHEMA> | null = null;

    const server = createServer((request, response) => {
      const attempts = existsSync(workspaces) ? readdirSync(workspaces) : [];

      received.push({
        url: request.url ?? "",
        tokenValid: request.headers.authorization === "Bearer synthetic-worker-token",
        checkoutStillPresent:
          attempts.length === 1 &&
          existsSync(join(workspaces, attempts[0] ?? "", "client", "README.md")),
      });
      request.resume();
      response.writeHead(200).end();
    });

    try {
      await Promise.all([mkdir(remotes), mkdir(config), mkdir(proof)]);
      await git("git", ["init", "--bare", bare]);
      await git("git", ["init", "-b", "main", seed]);
      await writeFile(join(seed, "README.md"), "synthetic repository\n");
      await git("git", ["-C", seed, "add", "README.md"]);
      await git("git", [
        "-C",
        seed,
        "-c",
        "user.name=Proof",
        "-c",
        "user.email=proof@example.invalid",
        "commit",
        "-m",
        "Seed",
      ]);
      await git("git", ["-C", seed, "push", bare, "main"]);
      await git("git", ["-C", bare, "symbolic-ref", "HEAD", "refs/heads/main"]);
      const mainHead = (await git("git", ["-C", seed, "rev-parse", "HEAD"])).stdout.trim();
      let serverHead = mainHead;

      if (scenario === "legacy-reservation") {
        await git("git", ["init", "--bare", serverBare]);
        await git("git", ["-C", seed, "push", serverBare, "main"]);
        await git("git", ["-C", serverBare, "symbolic-ref", "HEAD", "refs/heads/main"]);
        await git("git", ["-C", seed, "checkout", "-b", reservedBranch]);
        await writeFile(join(seed, "original-task.txt"), "preserve original task history\n");
        await git("git", ["-C", seed, "add", "original-task.txt"]);
        await git("git", [
          "-C",
          seed,
          "-c",
          "user.name=Proof",
          "-c",
          "user.email=proof@example.invalid",
          "commit",
          "-m",
          "Original task",
        ]);
        await git("git", ["-C", seed, "push", serverBare, reservedBranch]);
        serverHead = (await git("git", ["-C", seed, "rev-parse", "HEAD"])).stdout.trim();
      }

      await Promise.all(
        SOFTWARE_REPOSITORIES.map((name) =>
          symlink(
            scenario === "legacy-reservation" && name === "server" ? serverBare : bare,
            join(remotes, `${name}.git`),
          ),
        ),
      );

      const fakeCodex = join(root, "fake-codex");
      await writeFile(fakeCodex, FAKE_CODEX);
      await chmod(fakeCodex, 0o700);
      await mkdir(join(config, "software"));
      await writeFile(
        join(config, "software/config.json"),
        JSON.stringify({
          instructions: "Synthetic software worker.",
          codex: {
            executable: fakeCodex,
            model: null,
            reasoningEffort: null,
            mcps: { enabled: [], disabled: [] },
            plugins: { enabled: [], disabled: [] },
          },
          workspace: "product-software",
          invocations: {
            "structured-software": { input: "software-task-snapshot", completion: "github-pr" },
          },
        }),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();

      if (!address || !(address instanceof Object)) {
        throw new Error("Expected a local result listener");
      }

      const url = `http://127.0.0.1:${address.port}`;

      const environment = {
        PATH: process.env.PATH,
        HOME: root,
        LANG: process.env.LANG,
        FACTORY_AGENT_CONFIG_ROOT: config,
        FACTORY_SOFTWARE_WORKSPACE_ROOT: workspaces,
        FACTORY_TEST_PROOF_DIR: proof,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${pathToFileURL(`${remotes}/`).href}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/example-org/",
        GIT_TERMINAL_PROMPT: "0",
      };

      const softwareBranch = scenario === "legacy-reservation" ? reservedBranch : undefined;
      const firstInput = workerInput("job A", url, softwareBranch);
      const secondInput = workerInput("job B", url, softwareBranch);

      const first = await runWorker(firstInput, environment);
      expect(first.code, first.stderr).toBe(0);
      expect(await readdir(workspaces)).toEqual([]);
      cleanedAfterA = true;

      const second = await runWorker(secondInput, environment);
      expect(second.code, second.stderr).toBe(0);
      expect(await readdir(workspaces)).toEqual([]);
      cleanedAfterB = true;

      firstProof = v.parse(PROOF_SCHEMA, JSON.parse(await readFile(join(proof, "A.json"), "utf8")));
      secondProof = v.parse(
        PROOF_SCHEMA,
        JSON.parse(await readFile(join(proof, "B.json"), "utf8")),
      );

      for (const [receipt, branch] of [
        [firstProof, "feat/job-a-syntheti"],
        [secondProof, "feat/job-b-syntheti"],
      ] as const) {
        expect(receipt).toEqual({
          ownDirectoryOnly: true,
          inheritedMarker: false,
          repositories: SOFTWARE_REPOSITORIES.map((name) => ({
            name,
            branch: scenario === "legacy-reservation" ? reservedBranch : branch,
            head: name === "server" ? serverHead : mainHead,
          })),
        });
      }

      expect(received).toEqual([
        { url: "/failed", tokenValid: true, checkoutStillPresent: true },
        { url: "/failed", tokenValid: true, checkoutStillPresent: true },
      ]);
    } finally {
      await testInfo.attach("software-workspace-receipt", {
        body: Buffer.from(
          JSON.stringify({ received, cleanedAfterA, cleanedAfterB, firstProof, secondProof }),
        ),
        contentType: "application/json",
      });

      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }

      await rm(root, { recursive: true, force: true });
    }
  });
}
