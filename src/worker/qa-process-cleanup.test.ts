import { describe, expect, it } from "vitest";
import { QA_PROCESS_GROUP_LEADER_ENV } from "../dispatcher/local-qa-process-launcher.ts";
import { findDescendants, stopQaDescendants } from "./qa-process-cleanup.ts";

describe("QA descendant cleanup", () => {
  it("selects only descendants, deepest first", () => {
    expect(
      findDescendants(
        [
          { pid: 11, parentPid: 10 },
          { pid: 12, parentPid: 11 },
          { pid: 20, parentPid: 1 },
        ],
        10,
      ),
    ).toEqual([12, 11]);
  });

  it("signals descendants only when the launcher marker is present", async () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    let reads = 0;

    const list = async () => {
      reads += 1;

      return reads === 1
        ? [
            { pid: 11, parentPid: 10 },
            { pid: 12, parentPid: 11 },
          ]
        : [{ pid: 11, parentPid: 10 }];
    };

    await stopQaDescendants(
      { [QA_PROCESS_GROUP_LEADER_ENV]: "1" },
      10,
      list,
      (pid, signal) => signals.push([pid, signal]),
      async () => undefined,
    );

    expect(signals).toEqual([
      [12, "SIGTERM"],
      [11, "SIGTERM"],
      [11, "SIGKILL"],
    ]);

    signals.length = 0;
    await stopQaDescendants({}, 10, list, (pid, signal) => signals.push([pid, signal]));
    expect(signals).toEqual([]);
  });
});
