import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import type { PullRequestReference } from "../tasks/task-input.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";

// The native callback must use the reserved target, including completion replay.
test.each([false, true])(
  "native publication enforces the reserved branch (linked=%s)",
  async (linked) => {
    const root = await mkdtemp(join(tmpdir(), "factory-branch-callback-"));
    const db = openFactoryDatabase(join(root, "factory.sqlite"));
    const store = new TaskStore(db);
    const branch = linked ? "feat/original-pro-ai" : "feat/pro-ai-task";

    const source = {
      repository: "server" as const,
      branch,
      url: "https://github.com/example-org/server/pull/1",
    };

    store.createTask("task", {
      source: "cli",
      title: "Pro AI",
      description: "Synthetic",
      complexity: "S",
      taskTypes: [],
      pullRequests: linked ? [source] : [],
    });
    store.reserveNextWorkOrder("attempt", digestAttemptCredential("synthetic-token"));
    const server = createCoordinatorServer(store);

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();

      if (!address || !(address instanceof Object)) {
        throw new Error("No server");
      }

      const api = `http://127.0.0.1:${address.port}/tasks/task/software-attempts/attempt`;

      const post = (
        path: string,
        body: PullRequestReference | { publications: PullRequestReference[] },
      ) =>
        fetch(api + path, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer synthetic-token" },
          body: JSON.stringify(body),
        });

      expect(
        (await post("/publications", { ...source, branch: "factory/unwanted-replacement" })).status,
      ).toBe(400);
      expect((await post("/publications", source)).status).toBe(200);
      expect((await post("/prepped", { publications: [source] })).status).toBe(200);
      expect((await post("/prepped", { publications: [source] })).status).toBe(200);
      expect(store.getTask("task")?.state).toBe("prepped");
      await mkdir("test-results/branch-policy", { recursive: true });
      await writeFile(
        `test-results/branch-policy/native-${linked}.json`,
        JSON.stringify({
          branch,
          taskState: store.getTask("task")?.state,
          publicationReplayAccepted: true,
        }),
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
