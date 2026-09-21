import { describe, expect, it } from "vitest";
import type { Task } from "../task.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import { GitHubSoftwarePublisher, githubRepositoryName } from "./software-publisher.ts";

describe("GitHubSoftwarePublisher", () => {
  it("commits, pushes, and reuses the connected pull request", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      " M src/board.ts",
      "git@github.com:product/client.git",
      "https://github.com/product/client/pull/42",
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish(
        { branch: "fix/board-loading", path: "/workers/client" },
        task("fix/board-loading"),
      ),
    ).resolves.toEqual({
      pullRequestBranch: "fix/board-loading",
      pullRequestUrl: "https://github.com/product/client/pull/42",
    });
    expect(commandRunner.calls).toEqual([
      readCall("git", ["-C", "/workers/client", "status", "--porcelain"]),
      readCall("git", ["-C", "/workers/client", "remote", "get-url", "origin"]),
      readCall("gh", [
        "pr",
        "view",
        "fix/board-loading",
        "--repo",
        "product/client",
        "--json",
        "url",
        "--jq",
        ".url",
      ]),
      runCall("git", ["-C", "/workers/client", "add", "--all"]),
      runCall("git", [
        "-C",
        "/workers/client",
        "commit",
        "--message",
        "task-1: Repair board loading",
      ]),
      runCall("git", [
        "-C",
        "/workers/client",
        "push",
        "--set-upstream",
        "origin",
        "fix/board-loading",
      ]),
    ]);
  });

  it("opens a pull request for a newly generated branch", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      "?? src/new-file.ts",
      "https://github.com/product/server.git",
      null,
      "https://github.com/product/server/pull/8",
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/server" }, task(null)),
    ).resolves.toEqual({
      pullRequestBranch: "factory/task-1",
      pullRequestUrl: "https://github.com/product/server/pull/8",
    });
    expect(commandRunner.calls.at(-1)).toEqual(
      readCall("gh", [
        "pr",
        "create",
        "--repo",
        "product/server",
        "--head",
        "factory/task-1",
        "--base",
        "staging",
        "--title",
        "Repair board loading",
        "--body",
        "Cards should load.",
      ]),
    );
  });

  it("rejects a failed pull request creation", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      " M src/board.ts",
      "git@github.com:product/client.git",
      null,
      null,
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/client" }, task(null)),
    ).rejects.toThrow("Failed to create a pull request for branch: factory/task-1");
  });

  it("rejects an unchanged repository before publishing", async () => {
    const commandRunner = new RecordingOutputCommandRunner([""]);
    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/client" }, task(null)),
    ).rejects.toThrow("Software agent completed without changing the repository");
    expect(commandRunner.calls).toEqual([
      readCall("git", ["-C", "/workers/client", "status", "--porcelain"]),
    ]);
  });

  it("rejects a missing connected pull request before committing", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      " M src/board.ts",
      "git@github.com:product/client.git",
      null,
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish(
        { branch: "fix/board-loading", path: "/workers/client" },
        task("fix/board-loading"),
      ),
    ).rejects.toThrow("Connected pull request was not found");
    expect(commandRunner.calls).toHaveLength(3);
  });

  it("rejects a non-GitHub origin before committing", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      " M src/board.ts",
      "ssh://git@example.com/product/client.git",
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/client" }, task(null)),
    ).rejects.toThrow(
      "Origin is not a supported GitHub repository: ssh://git@example.com/product/client.git",
    );
  });

  it("reports a failed Git read before changing the repository", async () => {
    const commandRunner = new RecordingOutputCommandRunner([null]);
    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/client" }, task(null)),
    ).rejects.toThrow("Git command failed: git -C /workers/client status --porcelain");
  });

  it("stops when a Git publishing command fails", async () => {
    const commandRunner = new RecordingOutputCommandRunner(
      [" M src/board.ts", "git@github.com:product/client.git", null],
      false,
    );

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    await expect(
      publisher.publish({ branch: "factory/task-1", path: "/workers/client" }, task(null)),
    ).rejects.toThrow("Git command failed: git -C /workers/client add --all");
  });

  it("normalizes the task title in its commit message", async () => {
    const commandRunner = new RecordingOutputCommandRunner([
      " M src/board.ts",
      "git@github.com:product/client.git",
      "https://github.com/product/client/pull/42",
    ]);

    const publisher = new GitHubSoftwarePublisher("staging", commandRunner);

    const input = {
      ...task("fix/board-loading"),
      title: "  Repair   board\nloading  ",
    };

    await publisher.publish({ branch: "fix/board-loading", path: "/workers/client" }, input);
    expect(commandRunner.calls).toContainEqual(
      runCall("git", [
        "-C",
        "/workers/client",
        "commit",
        "--message",
        "task-1: Repair board loading",
      ]),
    );
  });
});

describe("githubRepositoryName", () => {
  it.each([
    ["git@github.com:product/client.git", "product/client"],
    ["https://github.com/product/server.git", "product/server"],
    ["https://github.com/product/parser", "product/parser"],
    ["ssh://git@example.com/product/client.git", null],
    ["prefix-git@github.com:product/client.git", null],
    ["git@github.com:product/client.git trailing", null],
  ])("maps %s to %s", (remoteUrl, expected) => {
    expect(githubRepositoryName(remoteUrl)).toBe(expected);
  });
});

interface CommandCall {
  readonly method: "read" | "run";
  readonly executable: string;
  readonly args: readonly string[];
  readonly input: string;
}

class RecordingOutputCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly outputs: Array<string | null>;
  private readonly runResult: boolean;

  constructor(outputs: Array<string | null>, runResult = true) {
    this.outputs = outputs;
    this.runResult = runResult;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    this.calls.push({ method: "read", executable, args, input });

    return this.outputs.shift() ?? null;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    this.calls.push({ method: "run", executable, args, input });

    return this.runResult;
  }
}

function readCall(executable: string, args: readonly string[]): CommandCall {
  return { method: "read", executable, args, input: "" };
}

function runCall(executable: string, args: readonly string[]): CommandCall {
  return { method: "run", executable, args, input: "" };
}

function task(pullRequestBranch: string | null): Task {
  return {
    id: "task-1",
    source: "notion",
    sourceId: "notion-task-1",
    title: "Repair board loading",
    summary: null,
    description: "Cards should load.",
    complexity: "S",
    side: "Front",
    taskTypes: ["Bug"],
    pullRequestBranch,
    pullRequestUrl: pullRequestBranch === null ? null : "https://github.com/product/client/pull/42",
    state: "implementing",
    version: 3,
    queueEntry: null,
    activeAttempt: {
      id: "attempt-1",
      workType: "software",
      queueEntryId: "queue-1",
    },
    createdAt: "2026-04-20T10:00:00Z",
    updatedAt: "2026-04-20T10:00:00Z",
  };
}
