import { access } from "node:fs/promises";
import { join } from "node:path";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";

const FACTORY_REPOSITORY_MARKER = "product-factory-worker";

export interface PreparedRepository {
  readonly branch: string;
  readonly path: string;
}

export interface SoftwareRepository {
  prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository>;
}

export class DedicatedGitRepository implements SoftwareRepository {
  private readonly path: string;
  private readonly baseRef: string;
  private readonly commandRunner: CommandRunner;

  constructor(
    path: string,
    baseRef: string,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.path = path;
    this.baseRef = baseRef;
    this.commandRunner = commandRunner;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    await requireFactoryMarker(this.path);

    const branch = pullRequestBranch ?? taskBranch(taskId);

    if (
      pullRequestBranch &&
      !(await this.commandRunner.run("git", ["check-ref-format", "--branch", branch], ""))
    ) {
      throw new Error(`Connected pull request branch is invalid: ${branch}`);
    }

    await this.runGit(["-C", this.path, "reset", "--hard", "HEAD"]);
    await this.runGit(["-C", this.path, "clean", "-ffdx"]);
    await this.runGit(["-C", this.path, "fetch", "origin", "--prune"]);

    const remoteBranch = `refs/remotes/origin/${branch}`;

    const branchExists = await this.commandRunner.run(
      "git",
      ["-C", this.path, "show-ref", "--verify", "--quiet", remoteBranch],
      "",
    );

    if (pullRequestBranch && !branchExists) {
      throw new Error(`Connected pull request branch was not found on origin: ${branch}`);
    }

    await this.runGit([
      "-C",
      this.path,
      "checkout",
      "-B",
      branch,
      branchExists ? `origin/${branch}` : this.baseRef,
    ]);

    return { branch, path: this.path };
  }

  private async runGit(args: readonly string[]): Promise<void> {
    if (!(await this.commandRunner.run("git", args, ""))) {
      throw new Error(`Git repository preparation failed: git ${args.join(" ")}`);
    }
  }
}

export function taskBranch(taskId: string): string {
  const normalized = taskId
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");

  if (!normalized) {
    throw new Error("Task ID cannot produce a Git branch name");
  }

  return `factory/${normalized}`;
}

async function requireFactoryMarker(repositoryPath: string): Promise<void> {
  try {
    await access(join(repositoryPath, ".git", FACTORY_REPOSITORY_MARKER));
  } catch {
    throw new Error(
      `Refusing to reset ${repositoryPath}: .git/${FACTORY_REPOSITORY_MARKER} is missing`,
    );
  }
}
