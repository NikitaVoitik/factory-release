import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { qaArtifactDirectory, terminateAttemptProcesses } from "./local-qa-process-launcher.ts";

describe("local QA artifact directory", () => {
  it("isolates artifacts by task and attempt without allowing path traversal", () => {
    expect(qaArtifactDirectory("/factory/artifacts", "../task/1", "../attempt/2")).toBe(
      resolve("/factory/artifacts", "task-..%2Ftask%2F1", "attempt-..%2Fattempt%2F2"),
    );
  });
});

describe("QA attempt process cleanup", () => {
  it("terminates verified group members with TERM then KILL escalation", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const waits: number[] = [];

    await terminateAttemptProcesses(
      { pid: 42, exitCode: null, kill: () => true },
      (pid, signal) => signals.push([pid, signal]),
      async (milliseconds) => {
        waits.push(milliseconds);
      },
      async () => [
        { pid: 42, processGroupId: 42 },
        { pid: 43, processGroupId: 42 },
        { pid: 99, processGroupId: 99 },
      ],
    );

    expect(signals).toEqual([
      [42, "SIGTERM"],
      [43, "SIGTERM"],
      [42, "SIGKILL"],
      [43, "SIGKILL"],
    ]);
    expect(waits).toEqual([100]);
  });

  it("does not signal an unrelated group after the launched group disappears", async () => {
    const signals: number[] = [];
    let reads = 0;

    await terminateAttemptProcesses(
      { pid: 42, exitCode: 0, kill: () => true },
      (pid) => signals.push(pid),
      async () => undefined,
      async () => {
        reads += 1;

        return reads === 1 ? [{ pid: 43, processGroupId: 42 }] : [{ pid: 99, processGroupId: 42 }];
      },
    );

    expect(signals).toEqual([43]);
  });
});
