import { describe, expect, it } from "vitest";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { softwareTarget } from "./software-target.ts";

// Failures: replacing the original branch with a repair branch, choosing among
// conflicting linked branches, UUID names for new work, and retargeting old reservations.
function request(pullRequests: LaunchRequest["task"]["pullRequests"] = [], title = "Pro AI") {
  return { task: { id: "a-long-task-uuid", title, pullRequests } };
}

const original = {
  repository: "server" as const,
  branch: "feat/ProOnlyAPI",
  url: "https://github.com/example-org/server/pull/732",
};

describe("software branch policy", () => {
  it("keeps the original linked branch when a later factory repair exists", () => {
    const target = softwareTarget(
      request([
        original,
        {
          ...original,
          branch: "factory/old-repair",
          url: "https://github.com/example-org/server/pull/733",
          published: true,
        },
      ]),
    );

    expect(target.repositories).toContainEqual({
      repository: "server",
      branch: "feat/ProOnlyAPI",
      pullRequestUrl: original.url,
    });
  });
  it("rejects conflicting original branches in the same repository", () => {
    expect(() =>
      softwareTarget(
        request([
          original,
          { ...original, branch: "feat/other", url: "https://github.com/example-org/server/pull/734" },
        ]),
      ),
    ).toThrow("Ambiguous linked PR branches for server");
  });
  it.each([
    ["Pro AI", "feat/pro-ai"],
    ["", "feat/task"],
    ["Allow API to be used only on Pro Agency", "feat/allow-api-to-be"],
  ])("uses a short readable branch for new work: %s", (title, branch) => {
    expect(softwareTarget(request([], title)).branch).toBe(branch);
  });
  it("does not retarget a reserved factory branch after a naming policy update", () => {
    const target = softwareTarget({
      ...request([original]),
      softwareBranch: "factory/already-reserved",
    });

    expect(target.branch).toBe("factory/already-reserved");
    expect(target.repositories).toEqual([]);
  });
});
