import { describe, expect, it } from "vitest";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";
import { findProcessGroupMembers, stopQaProcessGroupMembers } from "./qa-process-cleanup.ts";

describe("QA process-group cleanup", () => {
  it("selects group members even when they have been reparented", () => {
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

  it("signals descendants only when the launcher marker is present", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    let reads = 0;

    const list = async () => {
      reads += 1;

      return reads === 1
        ? [
            { pid: 11, processGroupId: 10 },
            { pid: 12, processGroupId: 10 },
          ]
        : [{ pid: 11, processGroupId: 10 }];
    };

    await stopQaProcessGroupMembers(
      { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
      10,
      list,
      (pid, signal) => signals.push([pid, signal]),
      async () => undefined,
    );

    expect(signals).toEqual([
      [11, "SIGTERM"],
      [12, "SIGTERM"],
      [11, "SIGKILL"],
    ]);

    signals.length = 0;
    await stopQaProcessGroupMembers({}, 10, list, (pid, signal) => signals.push([pid, signal]));
    expect(signals).toEqual([]);
  });

  it("attempts every member before reporting signal errors", async () => {
    const signals: number[] = [];

    await expect(
      stopQaProcessGroupMembers(
        { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
        10,
        async () => [
          { pid: 11, processGroupId: 10 },
          { pid: 12, processGroupId: 10 },
        ],
        (pid) => {
          signals.push(pid);

          if (pid === 11) {
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          }
        },
        async () => undefined,
      ),
    ).rejects.toThrow("Failed to clean up QA process group");
    expect(signals).toEqual([11, 12, 11, 12]);
  });
});
