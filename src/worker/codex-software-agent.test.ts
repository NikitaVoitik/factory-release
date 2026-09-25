import { expect, it } from "vitest";
import type { SoftwareWorkerProcessInput } from "../dispatcher/local-software-process-launcher.ts";
import { CodexSoftwareAgent, createSoftwarePrompt } from "./codex-software-agent.ts";
import type { CommandRunner } from "./command-runner.ts";

it("runs Codex from the shared non-Git workspace and publishes changed repositories", async () => {
  const calls: { readonly args: readonly string[]; readonly input: string }[] = [];
  const input = workerInput();

  const agent = new CodexSoftwareAgent(
    {
      async prepare() {
        return {
          path: "/workspaces/task",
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
      },
      async changed() {
        return ["client"];
      },
    },
    {
      async publish(repositories) {
        expect(repositories[0]?.name).toBe("client");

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
    "codex",
    "gpt-test",
    undefined,
    undefined,
    {
      async run(_executable, args, prompt) {
        calls.push({ args, input: prompt });

        return true;
      },
    } satisfies CommandRunner,
  );

  await expect(agent.run(input)).resolves.toMatchObject({
    publications: [{ repository: "client" }],
  });
  expect(calls[0]?.args).toContain("--skip-git-repo-check");
  expect(calls[0]?.args).toEqual(expect.arrayContaining(["--model", "gpt-test"]));
  expect(calls[0]?.input).toContain(
    "client: https://github.com/example-org/client/pull/4 (feature/existing)",
  );
  expect(calls[0]?.input).toContain(
    "The current task description is authoritative; use linked pull requests as context",
  );
  expect(calls[0]?.input).toContain(
    "make the repository pre-commit hook pass, including any generated metadata",
  );
});

it("renders an explicit empty retained-PR context", () => {
  const input = workerInput();

  expect(
    createSoftwarePrompt({
      ...input,
      request: { ...input.request, task: { ...input.request.task, pullRequests: [] } },
    }),
  ).toContain("Existing pull requests: None");
});

it("includes the latest independent QA findings in repair prompts", () => {
  const input = workerInput();

  expect(
    createSoftwarePrompt({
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
    }),
  ).toContain(
    "[failed] Add preview to board\n  Expected: The selected file is added.\n  Observed: The request returned SOURCE_GROUP_NOT_FOUND.",
  );
});

it.each([
  [false, "exited without a successful result"],
  [true, "completed without changing a repository"],
] as const)(
  "reports why execution result %s cannot be published",
  async (executionResult, message) => {
    const agent = new CodexSoftwareAgent(
      {
        async prepare() {
          return preparedWorkspace();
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
  },
);

function preparedWorkspace() {
  return {
    path: "/workspaces/task",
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

function baseline(name: string) {
  return {
    head: "main",
    repository: { path: `/workspaces/task/${name}`, branch: "factory/task-1" },
  };
}

function workerInput(): SoftwareWorkerProcessInput {
  return {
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
