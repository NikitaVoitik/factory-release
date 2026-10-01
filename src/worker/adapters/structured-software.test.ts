import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SoftwareWorkerProcessInput } from "../../dispatcher/local-software-process-launcher.ts";
import { CodexStructuredSoftwareAdapter, createSoftwarePrompt } from "./structured-software.ts";
import type { CommandRunner } from "../command-runner.ts";

it("runs Codex from the shared non-Git workspace and publishes changed repositories", async () => {
  const calls: { readonly args: readonly string[]; readonly input: string }[] = [];
  const input = workerInput();
  const workspacePath = await mkdtemp(join(tmpdir(), "factory-software-agent-"));

  const agent = new CodexStructuredSoftwareAdapter(
    {
      async prepare() {
        return preparedWorkspace(workspacePath);
      },
      async changed() {
        return ["client"];
      },
    },
    {
      async publish(repositories) {
        expect(repositories[0]?.name).toBe("client");
        expect(repositories[0]?.description).toEqual({
          summary: "Implemented the repair.",
          testing: ["pnpm test passed"],
        });

        return {
          publications: [
            {
              repository: "client",
              branch: "factory/task-1",
              url: "https://github.com/example-org/client/pull/1",
            },
          ],
        };
      },
    },
    "Software identity supplied by the profile.",
    "codex",
    "gpt-test",
    undefined,
    undefined,
    {
      async run(_executable, args, prompt) {
        calls.push({ args, input: prompt });
        const outputIndex = args.indexOf("--output-last-message");
        const outputPath = args[outputIndex + 1];

        if (!outputPath) {
          throw new Error("missing output path");
        }

        await writeFile(
          outputPath,
          JSON.stringify({
            repositories: [
              {
                repository: "client",
                summary: "Implemented the repair.",
                testing: ["pnpm test passed"],
              },
            ],
          }),
        );

        return true;
      },
    } satisfies CommandRunner,
    ["plugins.example.enabled=true"],
  );

  await expect(agent.run(input)).resolves.toMatchObject({
    publications: [{ repository: "client" }],
  });
  expect(calls[0]?.args).toContain("--skip-git-repo-check");
  expect(calls[0]?.args).toEqual(expect.arrayContaining(["--model", "gpt-test"]));
  expect(calls[0]?.args).toContain("plugins.example.enabled=true");
  expect(calls[0]?.input).toContain(
    "client: https://github.com/example-org/client/pull/4 (feature/existing)",
  );
  expect(calls[0]?.input).toContain(
    "The current task description is authoritative; use linked pull requests as context",
  );
  expect(calls[0]?.input).toContain(
    "make the repository pre-commit hook pass, including any generated metadata",
  );
  expect(calls[0]?.input).toContain(
    "describe what you actually changed in each modified repository",
  );
  expect(calls[0]?.input).toContain("factory/repair-task-1");
  expect(calls[0]?.input).toContain("original PR author or task owner");
  expect(calls[0]?.input).toContain("Do not invent reviewer identity");
  await rm(workspacePath, { recursive: true, force: true });
});

it("renders an explicit empty retained-PR context", () => {
  const input = workerInput();

  expect(
    createSoftwarePrompt(
      {
        ...input,
        request: { ...input.request, task: { ...input.request.task, pullRequests: [] } },
      },
      "Software identity supplied by the profile.",
    ),
  ).toContain("Existing pull requests: None");
});

it("includes the latest independent QA findings in repair prompts", () => {
  const input = workerInput();

  const prompt = createSoftwarePrompt(
    {
      ...input,
      request: {
        ...input.request,
        qaReport: {
          outcome: "failed",
          summary: "Add to Board failed.",
          blockingReason: null,
          checks: [
            {
              checkId: "add-to-board",
              name: "Add preview to board",
              status: "failed",
              expected: "The selected file is added.",
              observed: "The request returned SOURCE_GROUP_NOT_FOUND.",
              evidence: [],
              startedAt: "2026-01-01T00:00:00.000Z",
              completedAt: "2026-01-01T00:00:01.000Z",
            },
          ],
          repositories: [],
          evidencePackage: { status: "unavailable", warnings: [] },
        },
      },
    },
    "Software identity supplied by the profile.",
  );

  expect(prompt).toContain(
    "[failed] Add preview to board\n  Expected: The selected file is added.\n  Observed: The request returned SOURCE_GROUP_NOT_FOUND.",
  );
});

it.each([
  [false, "exited without a successful result"],
  [true, "completed without changing a repository"],
] as const)(
  "reports why execution result %s cannot be published",
  async (executionResult, message) => {
    const workspacePath = await mkdtemp(join(tmpdir(), "factory-software-agent-"));

    const agent = new CodexStructuredSoftwareAdapter(
      {
        async prepare() {
          return preparedWorkspace(workspacePath);
        },
        async changed() {
          return [];
        },
      },
      {
        async publish() {
          throw new Error("unexpected publication");
        },
      },
      "Software identity supplied by the profile.",
      "codex",
      undefined,
      undefined,
      undefined,
      {
        async run() {
          return executionResult;
        },
      },
    );

    await expect(agent.run(workerInput())).rejects.toThrow(message);
    await rm(workspacePath, { recursive: true, force: true });
  },
);

it.each([
  [
    {
      repositories: [softwareDescription("client"), softwareDescription("client")],
    },
    "duplicate pull request descriptions",
  ],
  [{ repositories: [softwareDescription("server")] }, "did not describe changes for client"],
  [
    {
      repositories: [softwareDescription("client"), softwareDescription("server")],
    },
    "described unchanged repository server",
  ],
] as const)("rejects inaccurate pull request descriptions", async (result, message) => {
  const workspacePath = await mkdtemp(join(tmpdir(), "factory-software-agent-"));

  const agent = new CodexStructuredSoftwareAdapter(
    {
      async prepare() {
        return preparedWorkspace(workspacePath);
      },
      async changed() {
        return ["client"];
      },
    },
    {
      async publish() {
        throw new Error("unexpected publication");
      },
    },
    "Software identity supplied by the profile.",
    "codex",
    undefined,
    undefined,
    undefined,
    {
      async run(_executable, args) {
        const outputIndex = args.indexOf("--output-last-message");
        const outputPath = args[outputIndex + 1];

        if (!outputPath) {
          throw new Error("missing output path");
        }

        await writeFile(outputPath, JSON.stringify(result));

        return true;
      },
    },
  );

  await expect(agent.run(workerInput())).rejects.toThrow(message);
  await rm(workspacePath, { recursive: true, force: true });
});

function preparedWorkspace(path = "/workspaces/task") {
  return {
    path,
    repositories: {
      client: baseline("client"),
      server: baseline("server"),
      parser: baseline("parser"),
      "social-data-package": baseline("social-data-package"),
      admin_pannel: baseline("admin_pannel"),
      extension: baseline("extension"),
      signaling: baseline("signaling"),
      lambdas: baseline("lambdas"),
      viral_scraper: baseline("viral_scraper"),
    },
  };
}

function softwareDescription(repository: "client" | "server") {
  return {
    repository,
    summary: "Implemented the repair.",
    testing: ["pnpm test passed"],
  } as const;
}

function baseline(name: string) {
  return {
    head: "main",
    repository: { path: `/workspaces/task/${name}`, branch: "factory/task-1" },
  };
}

function workerInput(): SoftwareWorkerProcessInput {
  return {
    authorization: { bearerToken: "worker-token" },
    request: {
      attemptId: "attempt-1",
      claim: {
        id: "queue-1",
        taskId: "task-1",
        workType: "software",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-01-01T00:00:00Z",
        claimedAt: "2026-01-01T00:00:00Z",
        consumedAt: null,
        taskVersion: 2,
      },
      task: {
        id: "task-1",
        source: "cli",
        sourceId: null,
        externalId: null,
        title: "Repair",
        summary: null,
        description: "Repair it",
        complexity: "S",
        taskTypes: [],
        pullRequests: [
          {
            repository: "client",
            branch: "feature/existing",
            url: "https://github.com/example-org/client/pull/4",
          },
        ],
        state: "implementing",
        version: 2,
        queueEntry: null,
        activeAttempt: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    },
    resultUrls: {
      prepped: "http://coordinator/prepped",
      failed: "http://coordinator/failed",
      publication: "http://coordinator/publication",
    },
  };
}
