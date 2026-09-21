import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../cli/run-cli.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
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
          title: "Repair board loading",
          summary: "The board remains blank",
          description: "## Expected\n\nThe board loads its cards.",
          complexity: "S+",
          side: "Front",
          taskTypes: ["Bug", "Improvement"],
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
          "  factory task show <task-id>",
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
      await expect(runCli(["task", "other", "absent"], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "show", ""], dependencies)).rejects.toThrow("Usage:");
      await expect(runCli(["task", "show", "one", "two"], dependencies)).rejects.toThrow("Usage:");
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
});

interface ServerFixture {
  readonly apiUrl: string;
  readonly store: TaskStore;
}

async function withServer(
  storeIds: readonly string[],
  taskIds: readonly string[],
  run: (fixture: ServerFixture) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-api-test-"));
  const database = openFactoryDatabase(join(directory, "factory.sqlite"));

  const store = new TaskStore(database, createIdSequence(storeIds), () => "2026-04-20T10:00:00Z");

  const server = createCoordinatorServer(store, createIdSequence(taskIds));

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();

  if (address === null || !(address instanceof Object)) {
    throw new Error("Expected the coordinator to listen on a TCP address");
  }

  try {
    await run({ apiUrl: addressUrl(address), store });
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

function addressUrl(address: AddressInfo): string {
  return `http://127.0.0.1:${address.port}`;
}

type JsonRequestBody = Readonly<Record<string, string | readonly string[]>>;

function jsonRequest(body: JsonRequestBody): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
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
