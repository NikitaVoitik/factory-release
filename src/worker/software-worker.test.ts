import { expect, it, vi } from "vitest";
import type {
  SoftwareAgentInput,
  SoftwareWorkerProcessInput,
} from "../dispatcher/local-software-process-launcher.ts";
import {
  CommandSoftwareAgent,
  parseSoftwareWorkerInput,
  runSoftwareWorker,
} from "./software-worker.ts";

it("delivers the complete software result to the prepped callback", async () => {
  const publication = {
    publications: [
      {
        repository: "client" as const,
        branch: "factory/task-1",
        url: "https://github.com/example-org/client/pull/1",
      },
    ],
  };

  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
  let agentInput: SoftwareAgentInput | undefined;

  await runSoftwareWorker(input(), {
    agent: {
      async run(received) {
        agentInput = received;

        return publication;
      },
    },
    fetch,
  });

  expect(fetch).toHaveBeenCalledWith(
    "http://coordinator/prepped",
    expect.objectContaining({ body: JSON.stringify(publication) }),
  );
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
    "Bearer worker-token",
  );
  expect(agentInput).not.toHaveProperty("authorization");
});

it("delivers agent failures to the failed callback", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
  const reportError = vi.fn<(error: Error) => void>();

  await runSoftwareWorker(input(), {
    agent: {
      async run() {
        throw new Error("agent failed");
      },
    },
    fetch,
    reportError,
  });

  expect(fetch).toHaveBeenCalledWith(
    "http://coordinator/failed",
    expect.objectContaining({ body: "null" }),
  );
  expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: "agent failed" }));
});

it("reports non-Error agent failures and sends an authenticated failure result", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
  const reportError = vi.fn<(error: Error) => void>();

  await runSoftwareWorker(input(), {
    agent: {
      async run() {
        throw "agent failed";
      },
    },
    fetch,
    reportError,
  });

  expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ message: "agent failed" }));
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
    "Bearer worker-token",
  );
});

it("rejects a coordinator error", async () => {
  await expect(
    runSoftwareWorker(input(), {
      agent: {
        async run() {
          return null;
        },
      },
      fetch: vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 500 })),
    }),
  ).rejects.toThrow("Coordinator rejected worker result with status 500");
});

it("parses command-agent publications and rejects invalid output", async () => {
  const valid = JSON.stringify({
    publications: [
      {
        repository: "server",
        branch: "factory/task-1",
        url: "https://github.com/example-org/server/pull/1",
      },
    ],
  });

  const runner = {
    async run() {
      return true;
    },
    read: vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(valid)
      .mockResolvedValue(null),
  };

  const agent = new CommandSoftwareAgent("agent", ["--json"], runner);

  await expect(agent.run(input())).resolves.toMatchObject({
    publications: [{ repository: "server" }],
  });
  await expect(agent.run(input())).resolves.toBeNull();
  expect(runner.read).toHaveBeenCalledWith("agent", ["--json"], JSON.stringify(input().request));
  expect(parseSoftwareWorkerInput(JSON.stringify(input()))).toEqual(input());
});

function input(): SoftwareWorkerProcessInput {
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
        pullRequests: [],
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
