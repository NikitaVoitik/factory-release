import { describe, expect, it } from "vitest";
import type { Task } from "../task.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import {
  GitHubSoftwarePublisher,
  githubRepositoryName,
  pullRequestBase,
  type ChangedSoftwareRepository,
} from "./software-publisher.ts";

describe("GitHubSoftwarePublisher", () => {
  it("commits and pushes before creating a repository-specific pull request", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "https://github.com/example-org/client/pull/7",
    });

    const published: string[] = [];

    const publisher = new GitHubSoftwarePublisher(runner, async (publication) => {
      published.push(publication.repository);
    });

    await expect(publisher.publish([changedRepository("client")], task())).resolves.toEqual({
      publications: [
        {
          repository: "client",
          branch: "factory/task-1",
          url: "https://github.com/example-org/client/pull/7",
        },
      ],
    });
    expect(runner.commands).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "env CI=true PNPM_CONFIG_OFFLINE=true PNPM_CONFIG_STRICT_DEP_BUILDS=false git -C /repos/client hook run --ignore-missing pre-commit",
        ),
        expect.stringContaining(
          "git -C /repos/client commit --no-verify --message task-1: Repair board",
        ),
        expect.stringContaining("git -C /repos/client push --set-upstream origin factory/task-1"),
        expect.stringContaining("gh pr create --repo example-org/client"),
        expect.stringContaining("--base staging"),
        expect.stringContaining("--title [ECM-42] Repair board"),
        expect.stringContaining(
          "--body ## What changed\n\nImplemented the repair.\n\n## Validation\n\n- pnpm test passed",
        ),
      ]),
    );
    expect(published).toEqual(["client"]);
  });

  it("keeps the current tree while incorporating an existing branch before reusing its PR", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "abc refs/heads/factory/task-1",
      pullRequest: "https://github.com/example-org/admin_pannel/pull/9",
      createdPullRequest: null,
    });

    const publisher = new GitHubSoftwarePublisher(runner);

    await publisher.publish([changedRepository("admin_pannel")], task());

    expect(runner.commands).toEqual(
      expect.arrayContaining([
        expect.stringContaining("merge --strategy=ours --no-edit origin/factory/task-1"),
        expect.stringContaining("push --set-upstream origin factory/task-1"),
        expect.stringContaining(
          "gh pr edit https://github.com/example-org/admin_pannel/pull/9 --title [ECM-42] Repair board --body ## What changed",
        ),
      ]),
    );
    expect(runner.commands.some((command) => command.includes("gh pr create"))).toBe(false);
  });

  it("publishes work based on a connected PR through the factory task branch", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "https://github.com/example-org/client/pull/7",
    });

    await new GitHubSoftwarePublisher(runner).publish(
      [changedRepository("client", "refactor/dialog")],
      task(),
    );

    expect(runner.commands).toEqual(
      expect.arrayContaining([
        "git -C /repos/client checkout -B factory/task-1",
        "git -C /repos/client push --set-upstream origin factory/task-1",
      ]),
    );
  });

  it("publishes sequentially and reports completed progress before a later failure", async () => {
    const progress: string[] = [];

    const publisher = new GitHubSoftwarePublisher(
      new RecordingRunner({ remoteBranch: "", pullRequest: null, createdPullRequest: "url" }, 2),
      async (publication) => {
        progress.push(publication.repository);
      },
    );

    await expect(
      publisher.publish([changedRepository("client"), changedRepository("server")], task()),
    ).rejects.toThrow("Git command failed");
    expect(progress).toEqual(["client"]);
  });

  it("publishes an existing uncommitted branch head without creating an empty commit", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "url",
      status: "",
      head: "agent-commit",
      staged: "",
    });

    await new GitHubSoftwarePublisher(runner).publish([changedRepository("server")], task());

    expect(runner.commands.some((command) => command.includes(" commit "))).toBe(false);
  });

  it("rejects an unchanged repository", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "url",
      status: "",
      head: "main-head",
    });

    await expect(
      new GitHubSoftwarePublisher(runner).publish([changedRepository("client")], task()),
    ).rejects.toThrow("without changing the repository");
  });

  it("rejects a missing pull request URL after a successful push", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "",
    });

    await expect(
      new GitHubSoftwarePublisher(runner).publish([changedRepository("client")], task()),
    ).rejects.toThrow("Failed to create a pull request");
  });

  it("rejects publication when repository-declared validation fails", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "url",
      validation: false,
    });

    await expect(
      new GitHubSoftwarePublisher(runner).publish([changedRepository("client")], task()),
    ).rejects.toThrow("Repository-declared pre-commit validation failed");
    expect(runner.commands.some((command) => command.includes(" commit "))).toBe(false);
  });
});

it("selects PR bases from repository policy", () => {
  expect(pullRequestBase("viral_scraper")).toBe("staging");
  expect(pullRequestBase("extension")).toBe("main");
});

it("recognizes supported GitHub remote forms", () => {
  expect(githubRepositoryName("git@github.com:example-org/client.git")).toBe("example-org/client");
  expect(githubRepositoryName("https://github.com/example-org/server")).toBe("example-org/server");
  expect(githubRepositoryName("https://example.com/example-org/client")).toBeNull();
});

class RecordingRunner implements OutputCommandRunner {
  readonly commands: string[] = [];
  private pushes = 0;

  constructor(
    private readonly outputs: {
      readonly remoteBranch: string;
      readonly pullRequest: string | null;
      readonly createdPullRequest: string | null;
      readonly status?: string;
      readonly head?: string;
      readonly staged?: string;
      readonly validation?: boolean;
    },
    private readonly failPush = Number.POSITIVE_INFINITY,
  ) {}

  async run(executable: string, args: readonly string[]): Promise<boolean> {
    this.commands.push(`${executable} ${args.join(" ")}`);

    if (args.includes("push")) {
      this.pushes += 1;

      return this.pushes !== this.failPush;
    }

    if (executable === "env") {
      return this.outputs.validation ?? true;
    }

    return true;
  }

  async read(executable: string, args: readonly string[]): Promise<string | null> {
    this.commands.push(`${executable} ${args.join(" ")}`);

    if (args.includes("status")) {
      return this.outputs.status ?? " M file.ts";
    }

    if (args.includes("rev-parse")) {
      return this.outputs.head ?? "main-head";
    }

    if (args.includes("get-url")) {
      return `https://github.com/example-org/${repositoryName(args)}.git`;
    }

    if (args.includes("--cached")) {
      return this.outputs.staged ?? "file.ts";
    }

    if (args.includes("ls-remote")) {
      return this.outputs.remoteBranch;
    }

    if (args.includes("view")) {
      return this.outputs.pullRequest;
    }

    if (args.includes("create")) {
      return this.outputs.createdPullRequest;
    }

    return "";
  }
}

function repositoryName(args: readonly string[]): string {
  return args[1]?.split("/").at(-1) ?? "client";
}

function changedRepository(
  name: ChangedSoftwareRepository["name"],
  branch = "factory/task-1",
): ChangedSoftwareRepository {
  return {
    name,
    head: "main-head",
    repository: { path: `/repos/${name}`, branch },
    description: {
      summary: "Implemented the repair.",
      testing: ["pnpm test passed"],
    },
  };
}

function task(): Task {
  return {
    id: "task-1",
    source: "notion",
    sourceId: "page-1",
    externalId: "ECM-42",
    title: "Repair board",
    summary: null,
    description: "Repair it.",
    complexity: "S",
    taskTypes: [],
    pullRequests: [],
    state: "implementing",
    version: 2,
    queueEntry: null,
    activeAttempt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}
