import { describe, expect, it } from "vitest";
import type { PreparedRepository, SoftwareRepository } from "./git-repository.ts";
import { ProductSoftwareRepository } from "./product-software-repository.ts";

describe("ProductSoftwareRepository", () => {
  it.each([
    ["https://github.com/example-org/client/pull/42", "client"],
    ["https://github.com/example-org/server/pull/42", "server"],
    ["https://github.com/example-org/parser/pull/42", "parser"],
    ["https://github.com/example-org/social-data-package/pull/42", "social-data-package"],
  ] as const)("routes %s to the %s workspace", async (pullRequestUrl, expectedRepository) => {
    const requests: RepositoryRequest[] = [];

    const repository = new ProductSoftwareRepository(
      "/factory/software",
      pullRequestUrl,
      undefined,
      (workspaceRoot, repositoryName) => {
        requests.push({ workspaceRoot, repositoryName });

        return new RecordingSoftwareRepository(requests);
      },
    );

    await expect(repository.prepare("task-1", "fix/board-loading")).resolves.toEqual({
      branch: "fix/board-loading",
      path: "/factory/software/selected",
    });
    expect(requests).toEqual([
      {
        workspaceRoot: "/factory/software",
        repositoryName: expectedRepository,
      },
      {
        taskId: "task-1",
        pullRequestBranch: "fix/board-loading",
      },
    ]);
  });

  it.each([
    {
      pullRequestUrl: null,
      pullRequestBranch: "fix/board-loading",
      expected: "requires a supported product pull request URL",
    },
    {
      pullRequestUrl: "https://github.com/example-org/client/pull/42",
      pullRequestBranch: null,
      expected: "requires its branch",
    },
    {
      pullRequestUrl: "https://github.com/other/client/pull/42",
      pullRequestBranch: "fix/board-loading",
      expected: "Unsupported product pull request URL",
    },
  ])(
    "rejects unroutable software work",
    async ({ pullRequestUrl, pullRequestBranch, expected }) => {
      const repository = new ProductSoftwareRepository("/factory/software", pullRequestUrl);

      await expect(repository.prepare("task-1", pullRequestBranch)).rejects.toThrow(expected);
    },
  );
});

type RepositoryRequest =
  | {
      readonly workspaceRoot: string;
      readonly repositoryName: string;
    }
  | {
      readonly taskId: string;
      readonly pullRequestBranch: string | null;
    };

class RecordingSoftwareRepository implements SoftwareRepository {
  private readonly requests: RepositoryRequest[];

  constructor(requests: RepositoryRequest[]) {
    this.requests = requests;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    this.requests.push({ taskId, pullRequestBranch });

    return {
      branch: pullRequestBranch ?? "unreachable",
      path: "/factory/software/selected",
    };
  }
}
