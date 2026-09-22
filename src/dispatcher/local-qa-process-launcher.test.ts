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
  it("terminates the POSIX process group with TERM then KILL escalation", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const waits: number[] = [];

    await terminateAttemptProcesses(
      { pid: 42, exitCode: null, kill: () => true },
      "linux",
      (pid, signal) => signals.push([pid, signal]),
      async (milliseconds) => {
        waits.push(milliseconds);
      },
    );

    expect(signals).toEqual([
      [-42, "SIGTERM"],
      [-42, "SIGKILL"],
    ]);
    expect(waits).toEqual([100]);
  });

  it("uses only the direct child fallback on Windows", async () => {
    const signals: Array<number | NodeJS.Signals | undefined> = [];

    await terminateAttemptProcesses(
      {
        pid: 42,
        exitCode: null,
        kill: (signal) => {
          signals.push(signal);

          return true;
        },
      },
      "win32",
    );

    expect(signals).toEqual(["SIGTERM"]);
  });
});
