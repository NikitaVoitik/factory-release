import { describe, expect, it } from "vitest";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { softwareTarget } from "./software-target.ts";

// Failures: replacing the original branch with a repair branch, choosing among
// conflicting linked branches, UUID names for new work, and retargeting old reservations.
function request(
  pullRequests: LaunchRequest["task"]["pullRequests"] = [],
  title = "Pro AI",
  taskTypes: LaunchRequest["task"]["taskTypes"] = [],
) {
  return { task: { id: "a-long-task-uuid", title, pullRequests, taskTypes } };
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
    ["Pro AI", [], "feat/pro-ai"],
    ["", [], "feat/task"],
    ["Allow API to be used only on Pro Agency", [], "feat/allow-api-to-be"],
    ["Board access", ["Bug"], "fix/board-access"],
    ["Fix API access", [], "fix/fix-api-access"],
    ["Repair board access", [], "fix/repair-board-access"],
    ["Refactor token storage", [], "refactor/refactor-token-storage"],
  ] as const)("uses a short readable branch for new work: %s", (title, taskTypes, branch) => {
    expect(softwareTarget(request([], title, [...taskTypes])).branch).toBe(branch);
  });
  it.each([
    "factory/already-reserved",
    "feat/already-reserved",
    "fix/already-reserved",
    "refactor/already-reserved",
  ])("does not rename reserved branch %s after a naming policy update", (branch) => {
    const target = softwareTarget({
      ...request([original], "Refactor token storage", ["Bug"]),
      softwareBranch: branch,
    });

    expect(target.branch).toBe(branch);
    expect(target.repositories).toEqual(
      branch.startsWith("factory/")
        ? []
        : [
            {
              repository: original.repository,
              branch: original.branch,
              pullRequestUrl: original.url,
            },
          ],
    );
  });
});
