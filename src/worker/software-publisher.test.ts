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
          branch: "fix/ecm-42-repair-board",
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
        expect.stringContaining(
          `git -C /repos/client push --set-upstream origin ${"a".repeat(40)}:refs/heads/fix/ecm-42-repair-board`,
        ),
        expect.stringContaining("gh pr create --repo example-org/client"),
        expect.stringContaining("--base staging"),
        expect.stringContaining("--title [ECM-42] Repair board"),
        expect.stringContaining(
          "--body Factory task: task-1\n\n## What changed\n\nImplemented the repair.\n\n## Validation\n\n- pnpm test passed",
        ),
      ]),
    );
    expect(published).toEqual(["client"]);
  });

  it("blocks divergent remote work rather than discarding human commits", async () => {
    const runner = new RecordingRunner({
      remoteBranch: "abc refs/heads/factory/task-1",
      pullRequest: "https://github.com/example-org/admin_pannel/pull/9",
      createdPullRequest: null,
    });

    const publisher = new GitHubSoftwarePublisher(runner);

    await expect(publisher.publish([changedRepository("admin_pannel")], task())).rejects.toThrow(
      "Remote branch changed",
    );
    expect(runner.commands.some((command) => command.includes("merge --strategy=ours"))).toBe(
      false,
    );
    expect(runner.commands.some((command) => command.includes(" push "))).toBe(false);
    expect(runner.commands.some((command) => command.includes("gh pr create"))).toBe(false);
  });

  it.each([
    ["closed", { ...verifiedPr(), state: "closed" }],
    [
      "wrong repository",
      { ...verifiedPr(), head: { ...verifiedPr().head, repo: { full_name: "other/client" } } },
    ],
    ["wrong branch", { ...verifiedPr(), head: { ...verifiedPr().head, ref: "unrelated" } }],
    ["unverifiable", null],
  ])("rejects %s publication without reporting completion", async (_name, sourcePr) => {
    const runner = new RecordingRunner({
      remoteBranch: "",
      pullRequest: null,
      createdPullRequest: "https://github.com/example-org/client/pull/7",
      verifiedPr: sourcePr,
    });

    await expect(
      new GitHubSoftwarePublisher(runner).publish([changedRepository("client")], task()),
    ).rejects.toThrow("not verifiable as open");
  });

  it("publishes sequentially and reports completed progress before a later failure", async () => {
    const progress: string[] = [];

    const publisher = new GitHubSoftwarePublisher(
      new RecordingRunner(
        {
          remoteBranch: "",
          pullRequest: null,
          createdPullRequest: "https://github.com/example-org/client/pull/7",
        },
        2,
      ),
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
      createdPullRequest: "https://github.com/example-org/server/pull/7",
      status: "",
      head: "b".repeat(40),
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
  expect(pullRequestBase("product-landing")).toBe("main");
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
      readonly verifiedPr?: ReturnType<typeof verifiedPr> | null;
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

    if (args.includes("merge-base")) {
      return this.outputs.remoteBranch.startsWith("main-head ");
    }

    return true;
  }

  async read(executable: string, args: readonly string[]): Promise<string | null> {
    this.commands.push(`${executable} ${args.join(" ")}`);

    if (executable === "gh" && args.includes("api")) {
      if ("verifiedPr" in this.outputs) {
        return this.outputs.verifiedPr ? JSON.stringify(this.outputs.verifiedPr) : null;
      }

      const repository = args[1]?.split("/")[2];

      return JSON.stringify({
        ...verifiedPr(),
        html_url: `https://github.com/example-org/${repository}/pull/7`,
        head: {
          ref: "fix/ecm-42-repair-board",
          sha: this.outputs.head ?? "a".repeat(40),
          repo: { full_name: `example-org/${repository}` },
        },
        base: { repo: { full_name: `example-org/${repository}` } },
      });
    }

    if (args.includes("status")) {
      return this.outputs.status ?? " M file.ts";
    }

    if (args.includes("rev-parse")) {
      return this.outputs.head ?? "a".repeat(40);
    }

    if (args.includes("symbolic-ref")) {
      return "fix/ecm-42-repair-board";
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

    if (args.includes("list")) {
      return JSON.stringify(this.outputs.pullRequest ? [{ url: this.outputs.pullRequest }] : []);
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
  branch = "fix/ecm-42-repair-board",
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

function verifiedPr() {
  return {
    html_url: "https://github.com/example-org/client/pull/7",
    state: "open",
    head: {
      ref: "fix/ecm-42-repair-board",
      sha: "a".repeat(40),
      repo: { full_name: "example-org/client" },
    },
    base: { repo: { full_name: "example-org/client" } },
  };
}
