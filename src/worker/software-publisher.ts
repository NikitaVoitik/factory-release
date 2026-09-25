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

export interface SoftwareChangeDescription {
  readonly summary: string;
  readonly testing: readonly string[];
}

export interface ChangedSoftwareRepository extends SoftwareRepositoryBaseline {
  readonly name: SoftwareRepositoryName;
  readonly description: SoftwareChangeDescription;
}

export interface SoftwarePublisher {
  publish(
    repositories: readonly ChangedSoftwareRepository[],
    task: Task,
  ): Promise<PublishedSoftware>;
}

export class GitHubSoftwarePublisher implements SoftwarePublisher {
  private readonly commandRunner: OutputCommandRunner;
  private readonly onPublished: (publication: SoftwarePublication) => Promise<void>;

  constructor(
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
    onPublished: (publication: SoftwarePublication) => Promise<void> = () => Promise.resolve(),
  ) {
    this.commandRunner = commandRunner;
    this.onPublished = onPublished;
  }

  async publish(
    repositories: readonly ChangedSoftwareRepository[],
    task: Task,
  ): Promise<PublishedSoftware> {
    const publications = await repositories.reduce<Promise<SoftwarePublication[]>>(
      async (pendingPublications, repository) => {
        const completed = await pendingPublications;
        const publication = await this.publishRepository(repository, task);

        await this.onPublished(publication);

        return [...completed, publication];
      },
      Promise.resolve([]),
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

    if (repository.branch !== branch) {
      await this.runGit(repository.path, ["checkout", "-B", branch]);
    }

    await this.runGit(repository.path, ["add", "--all"]);
    const staged = await this.readGit(repository.path, ["diff", "--cached", "--name-only"]);

    if (staged) {
      await this.runGit(repository.path, ["diff", "--cached", "--check"]);
      await this.runRepositoryValidation(repository.path);
      await this.runGit(repository.path, ["add", "--all"]);
      await this.runGit(repository.path, ["diff", "--cached", "--check"]);
      await this.runGit(repository.path, [
        "commit",
        "--no-verify",
        "--message",
        commitMessage(task.id, task.title),
      ]);
    }

    const remoteBranch = await this.readGit(repository.path, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${branch}`,
    ]);

    if (remoteBranch) {
      await this.runGit(repository.path, [
        "fetch",
        "origin",
        `${branch}:refs/remotes/origin/${branch}`,
      ]);
      await this.runGit(repository.path, [
        "merge",
        "--strategy=ours",
        "--no-edit",
        `origin/${branch}`,
      ]);
    }

    await this.runGit(repository.path, ["push", "--set-upstream", "origin", branch]);

    const existingUrl = await this.commandRunner.read(
      "gh",
      ["pr", "view", branch, "--repo", repositoryName, "--json", "url", "--jq", ".url"],
      "",
    );

    if (existingUrl) {
      if (
        !(await this.commandRunner.run(
          "gh",
          [
            "pr",
            "edit",
            existingUrl,
            "--title",
            pullRequestTitle(task),
            "--body",
            pullRequestBody(changed.description),
          ],
          "",
        ))
      ) {
        throw new Error(`Failed to update the pull request: ${existingUrl}`);
      }

      return { repository: changed.name, branch, url: existingUrl };
    }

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
        pullRequestBase(changed.name),
        "--title",
        pullRequestTitle(task),
        "--body",
        pullRequestBody(changed.description),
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

  private async runRepositoryValidation(repositoryPath: string): Promise<void> {
    const succeeded = await this.commandRunner.run(
      "env",
      [
        "CI=true",
        "PNPM_CONFIG_OFFLINE=true",
        "PNPM_CONFIG_STRICT_DEP_BUILDS=false",
        "git",
        "-C",
        repositoryPath,
        "hook",
        "run",
        "--ignore-missing",
        "pre-commit",
      ],
      "",
    );

    if (!succeeded) {
      throw new Error("Repository-declared pre-commit validation failed");
    }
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

export function pullRequestBase(repository: SoftwareRepositoryName): "main" | "staging" {
  const bases: Record<SoftwareRepositoryName, "main" | "staging"> = {
    client: "staging",
    server: "staging",
    parser: "staging",
    lambdas: "staging",
    viral_scraper: "staging",
    "social-data-package": "main",
    admin_pannel: "main",
    extension: "main",
    signaling: "main",
  };

  return bases[repository];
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

function pullRequestTitle(task: Task): string {
  const singleLineTitle = task.title.replace(/\s+/gu, " ").trim();
  const taskId = task.externalId ?? task.id;

  return `[${taskId}] ${singleLineTitle}`;
}

function pullRequestBody(description: SoftwareChangeDescription): string {
  return [
    "## What changed",
    "",
    description.summary,
    "",
    "## Validation",
    "",
    ...description.testing.map((result) => `- ${result}`),
  ].join("\n");
}
