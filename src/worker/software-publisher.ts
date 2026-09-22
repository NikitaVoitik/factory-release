import type { Task } from "../task.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import { taskBranch, type PreparedRepository } from "./git-repository.ts";
import type { SoftwareRepositoryName } from "../tasks/repositories.ts";
import type { SoftwareRepositoryBaseline } from "./product-software-workspace.ts";

export interface SoftwarePublication {
  readonly repository: SoftwareRepositoryName;
  readonly branch: string;
  readonly url: string;
}

export interface PublishedSoftware {
  readonly publications: readonly SoftwarePublication[];
}

export interface ChangedSoftwareRepository extends SoftwareRepositoryBaseline {
  readonly name: SoftwareRepositoryName;
}

export interface SoftwarePublisher {
  publish(
    repositories: readonly ChangedSoftwareRepository[],
    task: Task,
  ): Promise<PublishedSoftware>;
}

export class GitHubSoftwarePublisher implements SoftwarePublisher {
  private readonly pullRequestBase: string;
  private readonly commandRunner: OutputCommandRunner;
  private readonly onPublished: (publication: SoftwarePublication) => Promise<void>;

  constructor(
    pullRequestBase: string,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
    onPublished: (publication: SoftwarePublication) => Promise<void> = () => Promise.resolve(),
  ) {
    this.pullRequestBase = pullRequestBase;
    this.commandRunner = commandRunner;
    this.onPublished = onPublished;
  }

  async publish(
    repositories: readonly ChangedSoftwareRepository[],
    task: Task,
  ): Promise<PublishedSoftware> {
    const publications = await Promise.all(
      repositories.map(async (repository) => {
        const publication = await this.publishRepository(repository, task);
        await this.onPublished(publication);

        return publication;
      }),
    );

    return { publications };
  }

  private async publishRepository(
    changed: ChangedSoftwareRepository,
    task: Task,
  ): Promise<SoftwarePublication> {
    const repository: PreparedRepository = changed.repository;
    const status = await this.readGit(repository.path, ["status", "--porcelain"]);
    const head = await this.readGit(repository.path, ["rev-parse", "HEAD"]);

    if (!status && head === changed.head) {
      throw new Error("Software agent completed without changing the repository");
    }

    const repositoryName = await this.repositoryName(repository.path);
    const branch = taskBranch(task.id);

    const existingUrl = await this.commandRunner.read(
      "gh",
      ["pr", "view", branch, "--repo", repositoryName, "--json", "url", "--jq", ".url"],
      "",
    );

    if (existingUrl) {
      return { repository: changed.name, branch, url: existingUrl };
    }

    await this.runGit(repository.path, ["checkout", "-B", branch]);
    await this.runGit(repository.path, ["add", "--all"]);
    const staged = await this.readGit(repository.path, ["diff", "--cached", "--name-only"]);

    if (staged) {
      await this.runGit(repository.path, [
        "commit",
        "--message",
        commitMessage(task.id, task.title),
      ]);
    }

    await this.runGit(repository.path, ["push", "--set-upstream", "origin", branch]);

    const pullRequestUrl = await this.commandRunner.read(
      "gh",
      [
        "pr",
        "create",
        "--repo",
        repositoryName,
        "--head",
        branch,
        "--base",
        this.pullRequestBase,
        "--title",
        task.title,
        "--body",
        task.description,
      ],
      "",
    );

    if (!pullRequestUrl) {
      throw new Error(`Failed to create a pull request for branch: ${branch}`);
    }

    return {
      repository: changed.name,
      branch,
      url: pullRequestUrl,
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
