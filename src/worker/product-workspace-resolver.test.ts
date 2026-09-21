import { describe, expect, it } from "vitest";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import {
  ProductWorkspaceResolver,
  PRODUCT_REPOSITORIES,
  repositoryFromPullRequestUrl,
  type ProductRepository,
} from "./product-workspace-resolver.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { PreparedRepository, SourceRepository } from "./git-repository.ts";

describe("ProductWorkspaceResolver", () => {
  it("prepares and installs only a local client for a client PR", async () => {
    const repositories = recordingRepositories();
    const commandRunner = new RecordingCommandRunner();
    const resolver = new ProductWorkspaceResolver(repositories, commandRunner);

    const prepared = await resolver.prepare(qaInput("local", "staging"));

    expect(repositoryRequests(repositories)).toEqual({
      client: [{ taskId: "task-1", branch: "factory/task-1" }],
      server: [],
      parser: [],
      "social-data-package": [],
    });
    expect(commandRunner.calls).toEqual([
      ["pnpm", ["--dir", "/workspaces/client", "install", "--frozen-lockfile"], ""],
    ]);
    expect(prepared.agentPath).toBe("/workspaces/client");
  });

  it("prepares server, parser, and social package as one local backend", async () => {
    const repositories = recordingRepositories();
    const commandRunner = new RecordingCommandRunner();
    const resolver = new ProductWorkspaceResolver(repositories, commandRunner);
    const input = qaInput("staging", "local");

    const serverInput = {
      ...input,
      request: {
        ...input.request,
        task: {
          ...input.request.task,
          pullRequestBranch: "feature/server-change",
          pullRequestUrl: "https://github.com/example-org/server/pull/91",
        },
      },
    } satisfies QaWorkerProcessInput;

    const prepared = await resolver.prepare(serverInput);

    expect(repositoryRequests(repositories)).toEqual({
      client: [],
      server: [{ taskId: "task-1", branch: "feature/server-change" }],
      parser: [{ taskId: "task-1", branch: null }],
      "social-data-package": [{ taskId: "task-1", branch: null }],
    });
    expect(commandRunner.calls).toEqual([
      ["npm", ["--prefix", "/workspaces/social-data-package", "ci"], ""],
      ["npm", ["--prefix", "/workspaces/social-data-package", "run", "build"], ""],
      ["npm", ["--prefix", "/workspaces/server", "ci"], ""],
      [
        "npm",
        [
          "--prefix",
          "/workspaces/server",
          "install",
          "--no-save",
          "--package-lock=false",
          "/workspaces/social-data-package",
        ],
        "",
      ],
      ["npm", ["--prefix", "/workspaces/parser", "ci"], ""],
      [
        "npm",
        [
          "--prefix",
          "/workspaces/parser",
          "install",
          "--no-save",
          "--package-lock=false",
          "/workspaces/social-data-package",
        ],
        "",
      ],
    ]);
    expect(prepared.agentPath).toBe("/workspaces/server");
  });

  it("prepares a connected repository as diff context for all-staging QA without installing it", async () => {
    const repositories = recordingRepositories();
    const commandRunner = new RecordingCommandRunner();
    const resolver = new ProductWorkspaceResolver(repositories, commandRunner);

    await resolver.prepare(qaInput("staging", "staging"));

    expect(repositoryRequests(repositories).client).toEqual([
      { taskId: "task-1", branch: "factory/task-1" },
    ]);
    expect(commandRunner.calls).toEqual([]);
  });

  it("uses a clean client base workspace when all targets are staging and there is no PR", async () => {
    const repositories = recordingRepositories();
    const resolver = new ProductWorkspaceResolver(repositories, new RecordingCommandRunner());
    const input = qaInput("staging", "staging");

    await resolver.prepare({
      ...input,
      request: {
        ...input.request,
        task: {
          ...input.request.task,
          pullRequestBranch: null,
          pullRequestUrl: null,
        },
      },
    });

    expect(repositoryRequests(repositories).client).toEqual([{ taskId: "task-1", branch: null }]);
  });
});

describe("repositoryFromPullRequestUrl", () => {
  it.each(PRODUCT_REPOSITORIES)("recognizes the %s repository", (repository) => {
    expect(repositoryFromPullRequestUrl(`https://github.com/example-org/${repository}/pull/42`)).toBe(
      repository,
    );
  });

  it("allows a missing connected PR", () => {
    expect(repositoryFromPullRequestUrl(null)).toBeNull();
  });

  it("rejects PRs outside supported product product repositories", () => {
    expect(() => repositoryFromPullRequestUrl("https://github.com/other/client/pull/42")).toThrow(
      "Unsupported product pull request URL",
    );
  });
});

interface RepositoryRequest {
  readonly taskId: string;
  readonly branch: string | null;
}

class RecordingRepository implements SourceRepository {
  readonly name: ProductRepository;
  readonly requests: RepositoryRequest[] = [];

  constructor(name: ProductRepository) {
    this.name = name;
  }

  async prepare(taskId: string, branch: string | null): Promise<PreparedRepository> {
    this.requests.push({ taskId, branch });

    return {
      branch: branch ?? `factory/${taskId}`,
      path: `/workspaces/${this.name}`,
    };
  }

  async prepareBase(taskId: string): Promise<PreparedRepository> {
    return this.prepare(taskId, null);
  }
}

class RecordingCommandRunner implements OutputCommandRunner {
  readonly calls: Array<readonly [string, readonly string[], string]> = [];

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    this.calls.push([executable, args, input]);

    return true;
  }

  async read(): Promise<string | null> {
    return null;
  }
}

function recordingRepositories() {
  return {
    client: new RecordingRepository("client"),
    server: new RecordingRepository("server"),
    parser: new RecordingRepository("parser"),
    "social-data-package": new RecordingRepository("social-data-package"),
  };
}

function repositoryRequests(
  repositories: Record<ProductRepository, RecordingRepository>,
): Record<ProductRepository, readonly RepositoryRequest[]> {
  return {
    client: repositories.client.requests,
    server: repositories.server.requests,
    parser: repositories.parser.requests,
    "social-data-package": repositories["social-data-package"].requests,
  };
}

function qaInput(client: "local" | "staging", backend: "local" | "staging"): QaWorkerProcessInput {
  return {
    runtimeSelection: { client, backend },
    artifactDirectory: "/artifacts/task-task-1/attempt-qa-attempt-1",
    request: {
      attemptId: "qa-attempt-1",
      claim: {
        id: "qa-queue-1",
        taskId: "task-1",
        workType: "qa",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-04-20T10:00:00Z",
        claimedAt: "2026-04-20T10:00:00Z",
        consumedAt: null,
        taskVersion: 5,
      },
      task: {
        id: "task-1",
        source: "notion",
        sourceId: "notion-page-1",
        title: "Repair board loading",
        summary: "Board requests fail",
        description: "Cards must load.",
        complexity: "S",
        side: "Front",
        taskTypes: ["Bug"],
        pullRequestBranch: "factory/task-1",
        pullRequestUrl: "https://github.com/example-org/client/pull/42",
        state: "qa_queued",
        version: 5,
        queueEntry: { id: "qa-queue-1", workType: "qa" },
        activeAttempt: null,
        createdAt: "2026-04-20T10:00:00Z",
        updatedAt: "2026-04-20T10:00:00Z",
      },
    },
    resultUrls: {
      passed: "http://coordinator.test/passed",
      failed: "http://coordinator.test/failed",
      blocked: "http://coordinator.test/blocked",
    },
  };
}
