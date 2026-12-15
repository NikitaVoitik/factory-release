import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OutputCommandRunner } from "./command-runner.ts";
import {
  DedicatedGitRepository,
  githubHttpsRemote,
  ProvisionedGitRepository,
  taskBranch,
} from "./git-repository.ts";

describe("DedicatedGitRepository", () => {
  it("resets a marked clone and creates a deterministic task branch", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([4]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("Task 123 / Fix", null)).resolves.toEqual({
        branch: "factory/task-123-fix",
        path: directory,
      });
      expect(commandRunner.calls).toEqual([
        [
          "git",
          [
            "-C",
            directory,
            "remote",
            "set-url",
            "origin",
            "https://github.com/example-org/client.git",
          ],
          "",
        ],
        ["git", ["-C", directory, "reset", "--hard", "HEAD"], ""],
        ["git", ["-C", directory, "clean", "-ffdx"], ""],
        ["git", ["-C", directory, "fetch", "origin", "--prune"], ""],
        [
          "git",
          [
            "-C",
            directory,
            "show-ref",
            "--verify",
            "--quiet",
            "refs/remotes/origin/factory/task-123-fix",
          ],
          "",
        ],
        ["git", ["-C", directory, "checkout", "-B", "factory/task-123-fix", "origin/main"], ""],
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("continues an existing remote task branch", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await repository.prepare("task-1", null);
      expect(commandRunner.calls.at(-1)).toEqual([
        "git",
        ["-C", directory, "checkout", "-B", "factory/task-1", "origin/factory/task-1"],
        "",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("forces a non-connected source workspace back to the configured base", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await repository.prepareBase("task-1");
      expect(commandRunner.calls).not.toContainEqual([
        "git",
        expect.arrayContaining(["show-ref"]),
        "",
      ]);
      expect(commandRunner.calls.at(-1)).toEqual([
        "git",
        ["-C", directory, "checkout", "-B", "factory/task-1", "origin/main"],
        "",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prefers the connected pull request branch", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", "fix/existing-pr")).resolves.toEqual({
        branch: "fix/existing-pr",
        path: directory,
      });
      expect(commandRunner.calls[0]).toEqual([
        "git",
        ["check-ref-format", "--branch", "fix/existing-pr"],
        "",
      ]);
      expect(commandRunner.calls.at(-1)).toEqual([
        "git",
        ["-C", directory, "checkout", "-B", "fix/existing-pr", "origin/fix/existing-pr"],
        "",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects an invalid connected pull request branch before resetting", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([0]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", "../invalid")).rejects.toThrow(
        "Connected pull request branch is invalid: ../invalid",
      );
      expect(commandRunner.calls).toHaveLength(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a missing connected branch without a PR ref to fetch", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([5]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", "fix/missing")).rejects.toThrow(
        "Connected pull request branch was not found on origin: fix/missing",
      );
      expect(commandRunner.calls).toHaveLength(6);
      expect(
        commandRunner.calls.some(
          ([, args]) =>
            args.includes("checkout") || args.some((arg) => arg.startsWith("refs/pull/")),
        ),
      ).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("creates a short new-work branch from main when no remote branch exists", async () => {
    const directory = factoryRepository();
    const runner = new RecordingCommandRunner([5]);

    try {
      await expect(
        new DedicatedGitRepository(directory, "origin/main", runner).prepare(
          "task",
          "feat/pro-ai",
          undefined,
          true,
        ),
      ).resolves.toEqual({ branch: "feat/pro-ai", path: directory });
      expect(runner.calls).toContainEqual([
        "git",
        ["-C", directory, "checkout", "-B", "feat/pro-ai", "origin/main"],
        "",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("blocks a new task from adopting an existing short branch", async () => {
    const directory = factoryRepository();

    try {
      await expect(
        new DedicatedGitRepository(
          directory,
          "origin/main",
          new RecordingCommandRunner([]),
        ).prepare("task", "feat/pro-ai", undefined, true),
      ).rejects.toThrow("Short branch already exists");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fetches the pull request head when its remote branch was deleted", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([5]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(
        repository.prepare(
          "task-1",
          "feat/deleted",
          "https://github.com/example-org/client/pull/654",
        ),
      ).resolves.toEqual({
        branch: "feat/deleted",
        path: directory,
      });
      expect(commandRunner.calls).toEqual(
        expect.arrayContaining([
          [
            "git",
            [
              "-C",
              directory,
              "fetch",
              "origin",
              "refs/pull/654/head:refs/remotes/origin/pull/654/head",
            ],
            "",
          ],
          [
            "git",
            [
              "-C",
              directory,
              "checkout",
              "-B",
              "feat/deleted",
              "refs/remotes/origin/pull/654/head",
            ],
            "",
          ],
        ]),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses to modify an unmarked repository", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-unmarked-repository-"));
    mkdirSync(join(directory, ".git"));

    const commandRunner = new RecordingCommandRunner([]);
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", null)).rejects.toThrow("Refusing to reset");
      expect(commandRunner.calls).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("stops when a Git preparation command fails", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([3]);
    const repository = new DedicatedGitRepository(directory, "origin/staging", commandRunner);

    try {
      await expect(repository.prepare("task-1", null)).rejects.toThrow(
        `Git repository preparation failed: git -C ${directory} fetch origin --prune`,
      );
      expect(commandRunner.calls).toHaveLength(4);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves an HTTPS GitHub origin unchanged", async () => {
    const directory = factoryRepository();

    const commandRunner = new RecordingCommandRunner(
      [2],
      "https://github.com/example-org/client.git",
    );

    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", null)).rejects.toThrow(
        `Git repository preparation failed: git -C ${directory} fetch origin --prune`,
      );
      expect(commandRunner.calls).not.toContainEqual([
        "git",
        expect.arrayContaining(["set-url"]),
        "",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a non-GitHub origin before resetting", async () => {
    const directory = factoryRepository();
    const commandRunner = new RecordingCommandRunner([], "git@gitlab.com:example-org/client.git");
    const repository = new DedicatedGitRepository(directory, "origin/main", commandRunner);

    try {
      await expect(repository.prepare("task-1", null)).rejects.toThrow(
        "Origin must be an SSH or HTTPS GitHub repository",
      );
      expect(commandRunner.calls).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("ProvisionedGitRepository", () => {
  it("clones a missing HTTPS repository and marks it before preparation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "product-provisioned-repository-"));
    const repositoryPath = join(directory, "client");
    const commandRunner = new ProvisioningCommandRunner(repositoryPath);

    const repository = new ProvisionedGitRepository(
      repositoryPath,
      "git@github.com:example-org/client.git",
      "origin/main",
      commandRunner,
    );

    try {
      await expect(repository.prepare("task-1", null)).resolves.toEqual({
        branch: "factory/task-1",
        path: repositoryPath,
      });
      expect(commandRunner.calls[0]).toEqual([
        "git",
        [
          "clone",
          "--origin",
          "origin",
          "https://github.com/example-org/client.git",
          repositoryPath,
        ],
        "",
      ]);
      expect(existsSync(join(repositoryPath, ".git", "product-factory-worker"))).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("taskBranch", () => {
  it.each([
    { taskId: "Task 123 / Fix", expected: "factory/task-123-fix" },
    { taskId: "__ABC__", expected: "factory/abc" },
  ])("maps $taskId to $expected", ({ taskId, expected }) => {
    expect(taskBranch(taskId)).toBe(expected);
  });

  it("rejects a task ID without branch-safe characters", () => {
    expect(() => taskBranch("___")).toThrow("Task ID cannot produce a Git branch name");
  });
});

describe("githubHttpsRemote", () => {
  it.each([
    {
      remoteUrl: "git@github.com:example-org/client.git",
      expected: "https://github.com/example-org/client.git",
    },
    {
      remoteUrl: "ssh://git@github.com/example-org/client",
      expected: "https://github.com/example-org/client.git",
    },
    {
      remoteUrl: "https://github.com/example-org/client.git",
      expected: "https://github.com/example-org/client.git",
    },
  ])("maps $remoteUrl to $expected", ({ remoteUrl, expected }) => {
    expect(githubHttpsRemote(remoteUrl)).toBe(expected);
  });

  it.each([
    "https://token@github.com/example-org/client.git",
    "http://github.com/example-org/client.git",
    "git@gitlab.com:example-org/client.git",
  ])("rejects unsupported or credential-bearing remote %s", (remoteUrl) => {
    expect(() => githubHttpsRemote(remoteUrl)).toThrow(
      "Origin must be an SSH or HTTPS GitHub repository",
    );
  });
});

type CommandCall = readonly [string, readonly string[], string];

class RecordingCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly failedCalls: ReadonlySet<number>;
  private readonly remoteUrl: string | null;

  constructor(
    failedCalls: readonly number[],
    remoteUrl: string | null = "git@github.com:example-org/client.git",
  ) {
    this.failedCalls = new Set(failedCalls);
    this.remoteUrl = remoteUrl;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    this.calls.push([executable, args, input]);

    return !this.failedCalls.has(this.calls.length - 1);
  }

  async read(): Promise<string | null> {
    return this.remoteUrl;
  }
}

class ProvisioningCommandRunner implements OutputCommandRunner {
  readonly calls: CommandCall[] = [];
  private readonly repositoryPath: string;

  constructor(repositoryPath: string) {
    this.repositoryPath = repositoryPath;
  }

  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    this.calls.push([executable, args, input]);

    if (args[0] === "clone") {
      mkdirSync(join(this.repositoryPath, ".git"), { recursive: true });
    }

    return true;
  }

  async read(): Promise<string | null> {
    return "https://github.com/example-org/client.git";
  }
}

function factoryRepository(): string {
  const directory = mkdtempSync(join(tmpdir(), "product-factory-repository-"));
  const gitDirectory = join(directory, ".git");

  mkdirSync(gitDirectory);
  writeFileSync(join(gitDirectory, "product-factory-worker"), "");

  return directory;
}
