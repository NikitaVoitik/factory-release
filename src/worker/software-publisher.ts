import type { Task } from "../task.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import type { PreparedRepository } from "./git-repository.ts";

export interface PublishedSoftware {
  readonly pullRequestBranch: string;
  readonly pullRequestUrl: string;
}

export interface SoftwarePublisher {
  publish(repository: PreparedRepository, task: Task): Promise<PublishedSoftware>;
}

export class GitHubSoftwarePublisher implements SoftwarePublisher {
  private readonly pullRequestBase: string;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    pullRequestBase: string,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.pullRequestBase = pullRequestBase;
    this.commandRunner = commandRunner;
  }

  async publish(repository: PreparedRepository, task: Task): Promise<PublishedSoftware> {
    const status = await this.readGit(repository.path, ["status", "--porcelain"]);

    if (!status) {
      throw new Error("Software agent completed without changing the repository");
    }

    const repositoryName = await this.repositoryName(repository.path);

    const existingUrl = await this.commandRunner.read(
      "gh",
      ["pr", "view", repository.branch, "--repo", repositoryName, "--json", "url", "--jq", ".url"],
      "",
    );

    if (task.pullRequestBranch && !existingUrl) {
      throw new Error(`Connected pull request was not found for branch: ${repository.branch}`);
    }

    await this.runGit(repository.path, ["add", "--all"]);
    await this.runGit(repository.path, ["commit", "--message", commitMessage(task.id, task.title)]);
    await this.runGit(repository.path, ["push", "--set-upstream", "origin", repository.branch]);

    const pullRequestUrl =
      existingUrl ??
      (await this.commandRunner.read(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          repositoryName,
          "--head",
          repository.branch,
          "--base",
          this.pullRequestBase,
          "--title",
          task.title,
          "--body",
          task.description,
        ],
        "",
      ));

    if (!pullRequestUrl) {
      throw new Error(`Failed to create a pull request for branch: ${repository.branch}`);
    }

    return {
      pullRequestBranch: repository.branch,
      pullRequestUrl,
    };
  }

  private async repositoryName(repositoryPath: string): Promise<string> {
    const remoteUrl = await this.readGit(repositoryPath, ["remote", "get-url", "origin"]);
    const repositoryName = githubRepositoryName(remoteUrl);

    if (!repositoryName) {
      throw new Error(`Origin is not a supported GitHub repository: ${remoteUrl}`);
    }

    return repositoryName;
  }

  private async readGit(repositoryPath: string, args: readonly string[]): Promise<string> {
    const output = await this.commandRunner.read("git", ["-C", repositoryPath, ...args], "");

    if (output === null) {
      throw new Error(`Git command failed: git -C ${repositoryPath} ${args.join(" ")}`);
    }

    return output;
  }

  private async runGit(repositoryPath: string, args: readonly string[]): Promise<void> {
    if (!(await this.commandRunner.run("git", ["-C", repositoryPath, ...args], ""))) {
      throw new Error(`Git command failed: git -C ${repositoryPath} ${args.join(" ")}`);
    }
  }
}

export function githubRepositoryName(remoteUrl: string): string | null {
  const match = /^(?:git@github\.com:|https:\/\/github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?$/u.exec(
    remoteUrl,
  );

  return match?.[1] ?? null;
}

function commitMessage(taskId: string, title: string): string {
  const singleLineTitle = title.replace(/\s+/gu, " ").trim();

  return `${taskId}: ${singleLineTitle}`;
}
