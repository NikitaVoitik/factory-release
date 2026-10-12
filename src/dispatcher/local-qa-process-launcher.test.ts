import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  qaArtifactDirectory,
  qaRuntimeSelection,
  terminateAttemptProcesses,
} from "./local-qa-process-launcher.ts";

interface MutableChild {
  pid: number;
  exitCode: number | null;
  kill(): boolean;
}

function requestWithNotionStatus(
  status?: "Prepped" | "In QA",
  repositories: readonly string[] = [],
) {
  return {
    claim: { notionTriggerStatus: status },
    task: {
      pullRequests: repositories.map((repository) => ({
        repository,
      })),
    },
  };
}

describe("local QA artifact directory", () => {
  it("isolates artifacts by task and attempt without allowing path traversal", () => {
    expect(qaArtifactDirectory("/factory/artifacts", "../task/1", "../attempt/2")).toBe(
      resolve("/factory/artifacts", "task-..%2Ftask%2F1", "attempt-..%2Fattempt%2F2"),
    );
  });
});

describe("QA runtime selection", () => {
  it("uses staging for In QA work without a connected candidate", () => {
    const configured = { client: "local", backend: "staging" } as const;

    expect(qaRuntimeSelection(requestWithNotionStatus("In QA"), configured)).toEqual({
      client: "staging",
      backend: "staging",
    });
  });

  // In QA is the post-review deployed-runtime check. Linked merged PRs are
  // provenance, not permission to switch that check to local branch execution.
  it.each([["client"], ["client", "server"], ["parser"], ["social-data-package"]])(
    "keeps post-review In QA on staging with linked repositories: %s",
    (...repositories) => {
      expect(
        qaRuntimeSelection(requestWithNotionStatus("In QA", repositories), {
          client: "local",
          backend: "local",
        }),
      ).toEqual({ client: "staging", backend: "staging" });
    },
  );

  it("selects the local branch runtime from connected repositories", () => {
    const configured = { client: "staging", backend: "staging" } as const;

    expect(qaRuntimeSelection(requestWithNotionStatus("Prepped", ["client"]), configured)).toEqual({
      client: "local",
      backend: "staging",
    });
    expect(qaRuntimeSelection(requestWithNotionStatus("Prepped", ["server"]), configured)).toEqual({
      client: "local",
      backend: "local",
    });
    expect(qaRuntimeSelection(requestWithNotionStatus(undefined, ["parser"]), configured)).toEqual({
      client: "local",
      backend: "local",
    });
    expect(qaRuntimeSelection(requestWithNotionStatus(), configured)).toBe(configured);
  });
});

describe("QA attempt process cleanup", () => {
  it("terminates verified group members with TERM then KILL escalation", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const waits: number[] = [];

    const snapshots = [
      [
        { pid: 42, processGroupId: 42 },
        { pid: 43, processGroupId: 42 },
        { pid: 99, processGroupId: 99 },
      ],
      [
        { pid: 42, processGroupId: 42 },
        { pid: 43, processGroupId: 42 },
      ],
    ];

    const child: MutableChild = {
      pid: 42,
      exitCode: null,
      kill: () => true,
    };

    await terminateAttemptProcesses(
      child,
      (pid, signal) => {
        signals.push([pid, signal]);

        if (signal === "SIGKILL" && pid === 42) {
          child.exitCode = 0;
        }
      },
      async (milliseconds) => {
        waits.push(milliseconds);
      },
      async () => snapshots.shift() ?? [],
    );

    expect(signals).toEqual([
      [42, "SIGTERM"],
      [43, "SIGTERM"],
      [42, "SIGKILL"],
      [43, "SIGKILL"],
    ]);
    expect(waits).toEqual([100, 25]);
  });

  it("never enumerates or signals after normal worker exit", async () => {
    const signals: number[] = [];
    let reads = 0;

    await terminateAttemptProcesses(
      { pid: 42, exitCode: 0, kill: () => true },
      (pid) => signals.push(pid),
      async () => undefined,
      async () => {
        reads += 1;

        return [{ pid: 99, processGroupId: 42 }];
      },
    );

    expect(signals).toEqual([]);
    expect(reads).toBe(0);
  });

  it("does not signal a group unless the live child is its current leader", async () => {
    const signals: number[] = [];

    await terminateAttemptProcesses(
      { pid: 42, exitCode: null, kill: () => true },
      (pid) => signals.push(pid),
      async () => undefined,
      async () => [{ pid: 99, processGroupId: 42 }],
    );

    expect(signals).toEqual([]);
  });
});
