import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../cli/run-cli.ts";
import {
  LocalDispatcher,
  type LaunchRequest,
  type WorkerAuthorization,
  type WorkerHandle,
  type WorkerLauncher,
} from "../dispatcher/local-dispatcher.ts";
import type { NotionTaskSource } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { TaskInput } from "../tasks/task-input.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";

describe("coordinator task API", () => {
  it("creates, deduplicates, and reads a Notion task", async () => {
    await withServer(
      ["software-queue-1"],
      ["task-1", "unused-duplicate-id"],
      async ({ apiUrl, store }) => {
        const request = {
          source: "notion",
          sourceId: "notion-page-1",
          externalId: "ECM-42",
          title: "Repair board loading",
          summary: "The board remains blank",
          description: "## Expected\n\nThe board loads its cards.",
          complexity: "S+",
          taskTypes: ["Bug", "Improvement"],
          pullRequests: [
            {
              repository: "client",
              branch: "fix/board-loading",
              url: "https://github.com/example-org/client/pull/40",
            },
          ],
        };

        const created = await fetch(`${apiUrl}/tasks`, jsonRequest(request));
        const duplicate = await fetch(`${apiUrl}/tasks`, jsonRequest(request));
        const fetched = await fetch(`${apiUrl}/tasks/task-1`);

        expect(created.status).toBe(201);
        expect(created.headers.get("content-type")).toBe("application/json; charset=utf-8");
        await expect(created.json()).resolves.toMatchObject({
          created: true,
          task: {
            id: "task-1",
            source: "notion",
            sourceId: "notion-page-1",
            externalId: "ECM-42",
            title: "Repair board loading",
            complexity: "S+",
            state: "software_queued",
          },
        });
        expect(duplicate.status).toBe(200);
        await expect(duplicate.json()).resolves.toMatchObject({
          created: false,
          task: { id: "task-1" },
        });
        expect(fetched.status).toBe(200);
        await expect(fetched.json()).resolves.toMatchObject({
          task: {
            id: "task-1",
            description: "## Expected\n\nThe board loads its cards.",
            taskTypes: ["Bug", "Improvement"],
            pullRequests: [
              {
                repository: "client",
                branch: "fix/board-loading",
                url: "https://github.com/example-org/client/pull/40",
              },
            ],
          },
        });
        expect(store.getQueuedEntries()).toHaveLength(1);
      },
    );
  });

  it("rejects malformed and invalid task requests", async () => {
    await withServer([], [], async ({ apiUrl }) => {
      const malformed = await fetch(`${apiUrl}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      });

      const missingSourceId = await fetch(
        `${apiUrl}/tasks`,
        jsonRequest({
          source: "notion",
          externalId: "ECM-42",
          title: "Missing page ID",
          description: "Description",
          complexity: "M",
        }),
      );

      const blankTitle = await fetch(
        `${apiUrl}/tasks`,
        jsonRequest({
          title: " ",
          description: "Description",
          complexity: "M",
        }),
      );

      const missingTask = await fetch(`${apiUrl}/tasks/absent`);

      const missingQaReport = await fetch(`${apiUrl}/tasks/absent/qa-report`);

      const invalidQaReport = await fetch(`${apiUrl}/tasks/absent/qa-attempts/attempt-1/passed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          outcome: "passed",
          summary: "Legacy report without evidence metadata.",
          blockingReason: null,
          checks: [
            {
              checkId: "legacy-check",
              name: "Legacy check",
              status: "passed",
              expected: "The behavior works.",
              observed: "The behavior worked.",
              evidence: [],
              startedAt: "2026-04-20T10:00:00.000Z",
              completedAt: "2026-04-20T10:01:00.000Z",
            },
          ],
        }),
      });

      const getCollection = await fetch(`${apiUrl}/tasks`);

      const postItem = await fetch(`${apiUrl}/tasks/absent`, jsonRequest({}));

      const postOtherRoute = await fetch(`${apiUrl}/other`, jsonRequest({}));

      const deleteItem = await fetch(`${apiUrl}/tasks/absent`, { method: "DELETE" });

      const prefixedItem = await fetch(`${apiUrl}/prefix/tasks/absent`);

      const nestedItem = await fetch(`${apiUrl}/tasks/absent/extra`);

      const unsupportedMediaType = await fetch(`${apiUrl}/tasks`, {
        method: "POST",
        body: "{}",
      });

      const jsonWithCharset = await fetch(`${apiUrl}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: "{",
      });

      const missingRoute = await fetch(`${apiUrl}/other`);

      const internalFailure = await fetch(
        `${apiUrl}/tasks`,
        jsonRequest({
          title: "Valid task without an available generated ID",
          description: "Description",
          complexity: "M",
        }),
      );

      expect(malformed.status).toBe(400);
      await expect(malformed.json()).resolves.toEqual({ error: "invalid_json" });
      expect(missingSourceId.status).toBe(400);
      await expect(missingSourceId.json()).resolves.toEqual({
        error: "invalid_task",
        issues: ["Notion tasks require a sourceId"],
      });
      expect(blankTitle.status).toBe(400);
      await expect(blankTitle.json()).resolves.toEqual({
        error: "invalid_task",
        issues: ["Must contain non-whitespace text"],
      });
      expect(missingTask.status).toBe(404);
      await expect(missingTask.json()).resolves.toEqual({ error: "task_not_found" });
      expect(missingQaReport.status).toBe(404);
      await expect(missingQaReport.json()).resolves.toEqual({ error: "qa_report_not_found" });
      expect(invalidQaReport.status).toBe(401);
      await expect(invalidQaReport.json()).resolves.toEqual({ error: "worker_unauthorized" });
      expect(getCollection.status).toBe(404);
      expect(postItem.status).toBe(404);
      expect(postOtherRoute.status).toBe(404);
      expect(deleteItem.status).toBe(404);
      expect(prefixedItem.status).toBe(404);
      expect(nestedItem.status).toBe(404);
      expect(unsupportedMediaType.status).toBe(415);
      await expect(unsupportedMediaType.json()).resolves.toEqual({
        error: "content_type_must_be_application_json",
      });
      expect(jsonWithCharset.status).toBe(400);
      expect(missingRoute.status).toBe(404);
      await expect(missingRoute.json()).resolves.toEqual({ error: "route_not_found" });
      expect(internalFailure.status).toBe(500);
      await expect(internalFailure.json()).resolves.toEqual({ error: "internal_error" });

      const readPaths: string[] = [];

      const dependencies = {
        apiUrl,
        fetch,
        readFile: (path: string) => {
          readPaths.push(path);

          return "Description";
        },
        write: () => undefined,
      };

      await expect(runCli(["worker"], dependencies)).rejects.toThrow(
        [
          "Usage:",
          "  factory task add --title <title> --description-file <path> --complexity <size>",
          "  factory task add-notion <page-url>",
          "  factory task show <task-id>",
          "  factory task qa-report <task-id>",
        ].join("\n"),
      );
      await expect(runCli(["task", "add"], dependencies)).rejects.toThrow(
        "task add requires --title, --description-file, and --complexity",
      );
      await expect(
        runCli(["task", "add", "--description-file", "task.md", "--complexity", "M"], dependencies),
      ).rejects.toThrow("task add requires");
      await expect(
        runCli(["task", "add", "--title", "Title", "--complexity", "M"], dependencies),
      ).rejects.toThrow("task add requires");
      await expect(
        runCli(["task", "add", "--title", "Title", "--description-file", "task.md"], dependencies),
      ).rejects.toThrow("task add requires");
      await expect(
        runCli(
          [
            "task",
            "add",
            "--title",
            "Title",
            "--description-file",
            "task.md",
            "--complexity",
            "M",
            "--unexpected",
            "value",
          ],
          dependencies,
        ),
      ).rejects.toThrow("Unknown option '--unexpected'");
      await expect(runCli(["task", "show", "absent"], dependencies)).rejects.toThrow(
        "Coordinator returned 404",
      );
      await expect(runCli(["task", "add-notion"], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "other", "absent"], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "show", ""], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "show", "one", "two"], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "qa-report", ""], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "qa-report", "one", "two"], dependencies)).rejects.toThrow(
        "Usage:",
      );
      expect(readPaths).toEqual([]);
    });
  });

  it("accepts the smaller CLI representation through the same API", async () => {
    await withServer(["software-queue-1"], ["task-1"], async ({ apiUrl }) => {
      const output: string[] = [];
      const readPaths: string[] = [];

      await runCli(
        [
          "task",
          "add",
          "--title",
          "CLI task",
          "--description-file",
          "task.md",
          "--complexity",
          "XS",
        ],
        {
          apiUrl,
          fetch,
          readFile: (path) => {
            readPaths.push(path);

            return "Task body from a file";
          },
          write: (value) => output.push(value),
        },
      );
      await runCli(["task", "show", "task-1"], {
        apiUrl,
        fetch,
        readFile: () => "",
        write: (value) => output.push(value),
      });

      expect(output).toHaveLength(2);
      expect(output[0]).toContain('"created":true');
      expect(output[0]).toContain('"source":"cli"');
      expect(output[1]).toContain('"description":"Task body from a file"');
      expect(readPaths).toEqual(["task.md"]);
    });
  });

  it("imports and deduplicates a task from its Notion URL", async () => {
    const notionTaskSource = new RecordingNotionTaskSource({
      source: "notion",
      sourceId: "notion-page-1",
      title: "Notion task",
      description: "Implement this task.",
      complexity: "XS",
      taskTypes: [],
    });

    await withServer(
      ["software-queue-1"],
      ["task-1", "unused-duplicate-id"],
      async ({ apiUrl }) => {
        const output: string[] = [];

        await runCli(["task", "add-notion", "https://notion.so/task-notion-page-1"], {
          apiUrl,
          fetch,
          readFile: () => "",
          write: (value) => output.push(value),
        });

        const duplicate = await fetch(
          `${apiUrl}/tasks/notion`,
          jsonRequest({ url: "https://notion.so/task-notion-page-1" }),
        );

        expect(output).toHaveLength(1);
        expect(output[0]).toContain('"created":true');
        expect(output[0]).toContain('"source":"notion"');
        expect(output[0]).toContain('"sourceId":"notion-page-1"');
        expect(duplicate.status).toBe(200);
        await expect(duplicate.json()).resolves.toMatchObject({ created: false });
        expect(notionTaskSource.urls).toEqual([
          "https://notion.so/task-notion-page-1",
          "https://notion.so/task-notion-page-1",
        ]);
      },
      [],
      notionTaskSource,
    );
  });

  it("rejects Notion imports when the integration is unavailable or the URL is invalid", async () => {
    await withServer([], [], async ({ apiUrl }) => {
      const unavailable = await fetch(
        `${apiUrl}/tasks/notion`,
        jsonRequest({ url: "https://notion.so/task" }),
      );

      expect(unavailable.status).toBe(503);
      await expect(unavailable.json()).resolves.toEqual({ error: "notion_not_configured" });
    });

    const notionTaskSource = new RecordingNotionTaskSource({
      source: "notion",
      sourceId: "unused",
      title: "Unused",
      description: "Unused",
      complexity: "XS",
      taskTypes: [],
    });

    await withServer(
      [],
      [],
      async ({ apiUrl }) => {
        const invalid = await fetch(`${apiUrl}/tasks/notion`, jsonRequest({ url: "not a URL" }));

        expect(invalid.status).toBe(400);
        await expect(invalid.json()).resolves.toEqual({ error: "invalid_notion_task_url" });
      },
      [],
      notionTaskSource,
    );
  });

  it("dispatches a software worker and accepts its prepared result", async () => {
    await withServer(
      ["software-queue-1", "claim-1", "qa-queue-1"],
      ["task-1"],
      async ({ apiUrl, softwareLauncher, store }) => {
        const created = await fetch(
          `${apiUrl}/tasks`,
          jsonRequest({
            title: "Implement a task",
            description: "Make the requested change.",
            complexity: "S",
          }),
        );

        expect(created.status).toBe(201);

        const dispatched = await fetch(`${apiUrl}/dispatch`, { method: "POST" });

        expect(dispatched.status).toBe(200);
        await expect(dispatched.json()).resolves.toMatchObject({
          type: "started",
          attemptId: "software-attempt-1",
          task: { id: "task-1", state: "implementing" },
        });
        expect(softwareLauncher.requests).toMatchObject([
          {
            attemptId: "software-attempt-1",
            claim: {
              id: "software-queue-1",
              taskId: "task-1",
              workType: "software",
            },
            task: {
              id: "task-1",
              title: "Implement a task",
              description: "Make the requested change.",
              state: "software_queued",
            },
          },
        ]);
        expect(softwareLauncher.authorizations).toEqual([{ bearerToken: "worker-token-1" }]);

        const unauthorizedPublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          jsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
          }),
        );

        const incorrectCredential = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest(
            {
              publications: [
                {
                  repository: "client",
                  branch: "factory/task-1",
                  url: "https://github.com/example-org/client/pull/42",
                },
              ],
            },
            "wrong-token",
          ),
        );

        const malformedCredential = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          {
            method: "POST",
            headers: { authorization: "Basic worker-token-1", "content-type": "application/json" },
            body: "{}",
          },
        );

        expect(unauthorizedPublication.status).toBe(401);
        expect(unauthorizedPublication.headers.get("www-authenticate")).toBe("Bearer");
        await expect(unauthorizedPublication.json()).resolves.toEqual({
          error: "worker_unauthorized",
        });
        expect(incorrectCredential.status).toBe(401);
        expect(malformedCredential.status).toBe(401);
        expect(store.getTask("task-1")).toMatchObject({
          state: "implementing",
          activeAttempt: { id: "software-attempt-1" },
        });

        const missingPublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          authorizedPost("worker-token-1"),
        );

        const malformedPublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer worker-token-1",
              "content-type": "application/json",
            },
            body: "{",
          },
        );

        const invalidPublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest({
            publications: [{ repository: "client", branch: "", url: "not a URL" }],
          }),
        );

        expect(missingPublication.status).toBe(400);
        await expect(missingPublication.json()).resolves.toEqual({
          error: "invalid_software_publication",
        });
        expect(malformedPublication.status).toBe(400);
        expect(invalidPublication.status).toBe(400);

        const invalidProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest({ repository: "unknown", branch: "factory/task-1", url: "not a URL" }),
        );

        const unauthorizedProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          jsonRequest({
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          }),
        );

        const wrongCredentialProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest(
            {
              repository: "client",
              branch: "factory/task-1",
              url: "https://github.com/example-org/client/pull/42",
            },
            "wrong-token",
          ),
        );

        const mismatchedProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest({
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/server/pull/42",
          }),
        );

        const wrongBranchProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest({
            repository: "client",
            branch: "factory/another-task",
            url: "https://github.com/example-org/client/pull/42",
          }),
        );

        const publicationProgress = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest({
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          }),
        );

        const wrongProgressAttempt = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/wrong-attempt/publications`,
          workerJsonRequest({
            repository: "server",
            branch: "factory/task-1",
            url: "https://github.com/example-org/server/pull/43",
          }),
        );

        expect(invalidProgress.status).toBe(400);
        expect(unauthorizedProgress.status).toBe(401);
        expect(wrongCredentialProgress.status).toBe(401);
        expect(mismatchedProgress.status).toBe(400);
        expect(wrongBranchProgress.status).toBe(400);
        expect(publicationProgress.status).toBe(200);
        expect(wrongProgressAttempt.status).toBe(401);

        const prepared = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
          }),
        );

        expect(prepared.status).toBe(200);
        await expect(prepared.json()).resolves.toMatchObject({
          task: {
            id: "task-1",
            pullRequests: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
            state: "prepped",
            queueEntry: null,
            activeAttempt: null,
          },
        });
        expect(store.getAttempts("task-1")).toMatchObject([
          { id: "software-attempt-1", status: "succeeded" },
        ]);
        const history = store.getTaskHistory("task-1");

        const duplicate = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
          }),
        );

        const conflictingPublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/43",
              },
            ],
          }),
        );

        const conflictingOutcome = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/failed`,
          authorizedPost("worker-token-1"),
        );

        const latePublication = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/publications`,
          workerJsonRequest({
            repository: "client",
            branch: "factory/task-1",
            url: "https://github.com/example-org/client/pull/42",
          }),
        );

        expect(duplicate.status).toBe(200);
        expect(conflictingPublication.status).toBe(409);
        expect(conflictingOutcome.status).toBe(409);
        expect(latePublication.status).toBe(409);
        expect(store.getTaskHistory("task-1")).toEqual(history);
        expect(store.getTask("task-1")?.pullRequests).toMatchObject([
          { repository: "client", url: "https://github.com/example-org/client/pull/42" },
        ]);
      },
      ["software-attempt-1"],
    );
  });

  it("acknowledges the same QA result after its response is lost, but rejects a changed report", async () => {
    await withServer(
      ["software-queue-1", "claim-1", "qa-queue-1", "claim-2"],
      ["task-1"],
      async ({ apiUrl, store }) => {
        const input = {
          source: "notion" as const,
          sourceId: "page-1",
          title: "QA callback replay",
          description: "Check the result contract.",
          complexity: "L" as const,
          taskTypes: [],
        };

        store.createTask("task-1", input);
        await fetch(`${apiUrl}/dispatch`, { method: "POST" });
        await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/prepped`,
          workerJsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
          }),
        );
        expect(store.acceptNotionTrigger(input, "Prepped", "2026-04-20T10:00:01Z").outcome).toBe(
          "accepted",
        );
        await fetch(`${apiUrl}/dispatch`, { method: "POST" });

        const report = {
          outcome: "blocked",
          summary: "QA could not finish.",
          blockingReason: "The test environment was unavailable.",
          checks: [],
          repositories: [],
          evidencePackage: {
            status: "unavailable",
            warnings: ["Evidence could not be finalized."],
          },
        };

        const resultUrl = `${apiUrl}/tasks/task-1/qa-attempts/qa-attempt-1/blocked`;

        const first = await fetch(resultUrl, workerJsonRequest(report, "worker-token-2"));

        expect(first.status).toBe(200);
        const history = store.getTaskHistory("task-1");
        const { summary, ...reportWithoutSummary } = report;

        const duplicate = await fetch(
          resultUrl,
          workerJsonRequest({ summary, ...reportWithoutSummary }, "worker-token-2"),
        );

        const conflicting = await fetch(
          resultUrl,
          workerJsonRequest({ ...report, summary: "A different result." }, "worker-token-2"),
        );

        expect(duplicate.status).toBe(200);
        expect(conflicting.status).toBe(409);
        expect(store.getTaskHistory("task-1")).toEqual(history);
        expect(store.getAttempts("task-1")).toMatchObject([
          { id: "qa-attempt-1", status: "blocked" },
          { id: "software-attempt-1", status: "succeeded" },
        ]);
        expect(store.getLatestQaReport("task-1")?.report.summary).toBe(report.summary);
      },
      ["software-attempt-1", "qa-attempt-1"],
    );
  });

  it("rejects an invalid worker result and records software failure", async () => {
    await withServer(
      ["software-queue-1", "claim-1", "software-retry-queue"],
      ["task-1"],
      async ({ apiUrl, store }) => {
        await fetch(
          `${apiUrl}/tasks`,
          jsonRequest({
            title: "Fail a task",
            description: "This worker will fail.",
            complexity: "L",
          }),
        );
        await fetch(`${apiUrl}/dispatch`, { method: "POST" });

        const wrongAttempt = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/wrong-attempt/prepped`,
          workerJsonRequest({
            publications: [
              {
                repository: "client",
                branch: "factory/task-1",
                url: "https://github.com/example-org/client/pull/42",
              },
            ],
          }),
        );

        const failed = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/failed`,
          authorizedPost("worker-token-1"),
        );

        const missingTask = await fetch(
          `${apiUrl}/tasks/missing/software-attempts/software-attempt-1/failed`,
          authorizedPost("worker-token-1"),
        );

        expect(wrongAttempt.status).toBe(401);
        await expect(wrongAttempt.json()).resolves.toEqual({ error: "worker_unauthorized" });
        expect(failed.status).toBe(200);
        await expect(failed.json()).resolves.toMatchObject({
          task: { id: "task-1", state: "blocked" },
        });
        expect(missingTask.status).toBe(401);
        await expect(missingTask.json()).resolves.toEqual({ error: "worker_unauthorized" });

        const history = store.getTaskHistory("task-1");

        const repeatedFailure = await fetch(
          `${apiUrl}/tasks/task-1/software-attempts/software-attempt-1/failed`,
          authorizedPost("worker-token-1"),
        );

        expect(repeatedFailure.status).toBe(200);
        expect(store.getTaskHistory("task-1")).toEqual(history);

        const retried = await fetch(`${apiUrl}/tasks/task-1/software-retry`, {
          method: "POST",
        });

        const duplicateRetry = await fetch(`${apiUrl}/tasks/task-1/software-retry`, {
          method: "POST",
        });

        const missingRetry = await fetch(`${apiUrl}/tasks/missing/software-retry`, {
          method: "POST",
        });

        expect(retried.status).toBe(200);
        await expect(retried.json()).resolves.toMatchObject({
          task: {
            id: "task-1",
            state: "software_queued",
            queueEntry: { id: "software-retry-queue", workType: "software" },
          },
        });
        expect(duplicateRetry.status).toBe(409);
        await expect(duplicateRetry.json()).resolves.toEqual({ error: "invalid_transition" });
        expect(missingRetry.status).toBe(404);
        await expect(missingRetry.json()).resolves.toEqual({ error: "task_not_found" });
      },
      ["software-attempt-1"],
    );
  });
});

interface ServerFixture {
  readonly apiUrl: string;
  readonly softwareLauncher: RecordingLauncher;
  readonly store: TaskStore;
}

async function withServer(
  storeIds: readonly string[],
  taskIds: readonly string[],
  run: (fixture: ServerFixture) => Promise<void>,
  attemptIds: readonly string[] = [],
  notionTaskSource?: NotionTaskSource,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-api-test-"));
  const database = openFactoryDatabase(join(directory, "factory.sqlite"));

  const store = new TaskStore(database, createIdSequence(storeIds), () => "2026-04-20T10:00:00Z");
  const softwareLauncher = new RecordingLauncher();

  const dispatcher = new LocalDispatcher(
    store,
    softwareLauncher,
    new RecordingLauncher(),
    createIdSequence(attemptIds),
    createCredentialSequence(attemptIds.length),
  );

  const server = createCoordinatorServer(
    store,
    createIdSequence(taskIds),
    dispatcher,
    notionTaskSource,
  );

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();

  if (address === null || !(address instanceof Object)) {
    throw new Error("Expected the coordinator to listen on a TCP address");
  }

  try {
    await run({ apiUrl: addressUrl(address), softwareLauncher, store });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);

          return;
        }

        resolve();
      });
    });
    database.$client.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

class RecordingLauncher implements WorkerLauncher {
  readonly requests: LaunchRequest[] = [];
  readonly authorizations: WorkerAuthorization[] = [];

  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    this.requests.push(request);
    this.authorizations.push(authorization);

    return {
      abort: () => undefined,
      start: async () => undefined,
    };
  }
}

class RecordingNotionTaskSource implements NotionTaskSource {
  readonly urls: string[] = [];
  private readonly input: TaskInput;

  constructor(input: TaskInput) {
    this.input = input;
  }

  async fetchTask(pageUrl: string): Promise<TaskInput> {
    this.urls.push(pageUrl);

    return this.input;
  }
}

function addressUrl(address: AddressInfo): string {
  return `http://127.0.0.1:${address.port}`;
}

type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

type JsonRequestBody = Readonly<Record<string, JsonValue>>;

function jsonRequest(body: JsonRequestBody): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function workerJsonRequest(body: JsonRequestBody, credential = "worker-token-1"): RequestInit {
  return {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  };
}

function authorizedPost(credential: string): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
  };
}

function createCredentialSequence(count: number): () => string {
  return createIdSequence(
    Array.from({ length: count }, (_, index) => `worker-token-${String(index + 1)}`),
  );
}

function createIdSequence(ids: readonly string[]): () => string {
  let index = 0;

  return () => {
    const id = ids[index];

    if (!id) {
      throw new Error("Test requested more IDs than provided");
    }

    index += 1;

    return id;
  };
}
