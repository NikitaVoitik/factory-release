import { describe, expect, it } from "vitest";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";
import {
  findProcessGroupMembers,
  stopQaProcessGroupMembers,
  type QaProcessCleanupError,
  type ProcessRow,
} from "./qa-process-cleanup.ts";

describe("QA process-group cleanup", () => {
  it("selects group members without selecting the worker", () => {
    expect(
      findProcessGroupMembers(
        [
          { pid: 10, processGroupId: 10 },
          { pid: 11, processGroupId: 10 },
          { pid: 12, processGroupId: 10 },
          { pid: 20, processGroupId: 20 },
        ],
        10,
      ),
    ).toEqual([11, 12]);
  });

  it("rechecks after KILL until delayed exits leave the group empty", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];

    const snapshots: ProcessRow[][] = [
      [{ pid: 11, processGroupId: 10 }],
      [{ pid: 11, processGroupId: 10 }],
      [{ pid: 11, processGroupId: 10 }],
      [],
    ];

    await stopQaProcessGroupMembers(
      { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
      10,
      async () => snapshots.shift() ?? [],
      (pid, signal) => signals.push([pid, signal]),
      async () => undefined,
    );

    expect(signals).toEqual([
      [11, "SIGTERM"],
      [11, "SIGKILL"],
      [11, "SIGKILL"],
    ]);
  });

  it("kills a member that appears between snapshots", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];

    const snapshots: ProcessRow[][] = [
      [{ pid: 11, processGroupId: 10 }],
      [{ pid: 11, processGroupId: 10 }],
      [
        { pid: 11, processGroupId: 10 },
        { pid: 12, processGroupId: 10 },
      ],
      [],
    ];

    await stopQaProcessGroupMembers(
      { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
      10,
      async () => snapshots.shift() ?? [],
      (pid, signal) => signals.push([pid, signal]),
      async () => undefined,
    );

    expect(signals).toContainEqual([12, "SIGKILL"]);
  });

  it("returns a structured failure when the group remains occupied at the deadline", async () => {
    let clock = 0;

    await expect(
      stopQaProcessGroupMembers(
        { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
        10,
        async () => [{ pid: 11, processGroupId: 10 }],
        () => undefined,
        async (milliseconds) => {
          clock += milliseconds;
        },
        () => clock,
      ),
    ).rejects.toMatchObject({
      name: "QaProcessCleanupError",
      code: "QA_PROCESS_GROUP_CLEANUP_FAILED",
      message: "The QA process group could not be cleaned up",
    } satisfies Partial<QaProcessCleanupError>);
  });

  it("does nothing without the launcher marker", async () => {
    const signals: number[] = [];

    await stopQaProcessGroupMembers(
      {},
      10,
      async () => [{ pid: 11, processGroupId: 10 }],
      (pid) => signals.push(pid),
    );

    expect(signals).toEqual([]);
  });
});
