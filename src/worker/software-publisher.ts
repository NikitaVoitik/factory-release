import type { Task } from "../task.ts";
import * as v from "valibot";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import type { PreparedRepository } from "./git-repository.ts";
import { normalizePullRequestUrl, type SoftwareRepositoryName } from "../tasks/repositories.ts";
import type { SoftwareRepositoryBaseline } from "./product-software-workspace.ts";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import {
  softwareTarget,
  softwareRepositoryTarget,
  type SoftwareTarget,
} from "./software-target.ts";
import { verifySoftwarePullRequest } from "./software-pull-request.ts";
import { githubOrganization } from "../organization-settings.ts";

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
    request?: LaunchRequest,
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
    request?: LaunchRequest,
  ): Promise<PublishedSoftware> {
    const target = softwareTarget(request ?? { task });

    const publications = await repositories.reduce<Promise<SoftwarePublication[]>>(
      async (pendingPublications, repository) => {
        const completed = await pendingPublications;
        const publication = await this.publishRepository(repository, task, target);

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
    target: SoftwareTarget,
  ): Promise<SoftwarePublication> {
    const repository: PreparedRepository = changed.repository;
    const branch = softwareRepositoryTarget(target, changed.name).branch;

    if (repository.branch !== branch) {
      throw new Error(`Software prepared branch does not match task target: ${branch}`);
    }

    await this.requireCurrentBranch(repository.path, branch);

    const repositoryName = await this.repositoryName(repository.path);

    if (repositoryName !== `${githubOrganization()}/${changed.name}`) {
      throw new Error(`Publication repository does not match task target: ${changed.name}`);
    }

    await this.requirePushDestination(repository.path, repositoryName);

    const existingResponse = await this.commandRunner.read(
      "gh",
      [
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "open",
        "--repo",
        repositoryName,
        "--json",
        "url",
      ],
      "",
    );

    if (existingResponse === null) {
      throw new Error(`Unable to observe open task pull requests: ${branch}`);
    }

    const existing = v.parse(v.array(v.object({ url: v.string() })), JSON.parse(existingResponse));

    if (existing.length > 1) {
      throw new Error(`Task publication identity is ambiguous: ${branch}`);
    }

    const existingUrl = existing[0] ? normalizePullRequestUrl(changed.name, existing[0].url) : null;

    const status = await this.readGit(repository.path, ["status", "--porcelain"]);
    const head = await this.readGit(repository.path, ["rev-parse", "HEAD"]);

    if (!status && head === changed.head) {
      throw new Error("Software agent completed without changing the repository");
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

      if (
        !(await this.commandRunner.run(
          "git",
          ["-C", repository.path, "merge-base", "--is-ancestor", `origin/${branch}`, "HEAD"],
          "",
        ))
      ) {
        throw new Error(
          `Remote branch changed outside this task workspace: ${branch}; refresh the original branch and reapply the fix without discarding human commits.`,
        );
      }
    }

    await this.requireCurrentBranch(repository.path, branch);
    await this.requirePushDestination(repository.path, repositoryName);

    const publishedHead = await this.readGit(repository.path, ["rev-parse", "HEAD"]);

    await this.runGit(repository.path, [
      "push",
      "--set-upstream",
      "origin",
      `${publishedHead}:refs/heads/${branch}`,
    ]);

    if (existingUrl) {
      await verifySoftwarePullRequest(
        this.commandRunner,
        { repository: changed.name, branch, url: existingUrl },
        publishedHead,
      );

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
            pullRequestBody(task, changed.description),
          ],
          "",
        ))
      ) {
        throw new Error(`Failed to update the pull request: ${existingUrl}`);
      }

      return { repository: changed.name, branch, url: existingUrl };
    }

    const pullRequestResponse = await this.commandRunner.read(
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
        pullRequestBody(task, changed.description),
      ],
      "",
    );

    if (!pullRequestResponse) {
      throw new Error(`Failed to create a pull request for branch: ${branch}`);
    }

    const pullRequestUrl = normalizePullRequestUrl(changed.name, pullRequestResponse);

    await verifySoftwarePullRequest(
      this.commandRunner,
      { repository: changed.name, branch, url: pullRequestUrl },
      publishedHead,
    );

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

  private async requireCurrentBranch(repositoryPath: string, branch: string): Promise<void> {
    const currentBranch = await this.readGit(repositoryPath, ["symbolic-ref", "--short", "HEAD"]);

    if (currentBranch !== branch) {
      throw new Error(
        `Software checkout no longer matches task target branch: ${branch}; restore the verified checkout without discarding work.`,
      );
    }
  }

  private async requirePushDestination(
    repositoryPath: string,
    repositoryName: string,
  ): Promise<void> {
    const urls = (
      await this.readGit(repositoryPath, ["remote", "get-url", "--push", "--all", "origin"])
    ).split(/\r?\n/u);

    if (urls.length !== 1 || githubRepositoryName(urls[0] ?? "") !== repositoryName) {
      throw new Error(
        `Publication push destination does not match task repository: ${repositoryName}; restore a single approved origin push destination.`,
      );
    }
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
    "product-landing": "main",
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

export function pullRequestTitle(task: Task, title = task.title): string {
  const singleLineTitle = title
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\[ECM-[1-9]\d*\]\s*/u, "");

  const taskId = task.externalId ?? task.id;

  return `[${taskId}] ${singleLineTitle}`;
}

function pullRequestBody(task: Task, description: SoftwareChangeDescription): string {
  return [
    `Factory task: ${task.id}`,
    "",
    "## What changed",
    "",
    description.summary,
    "",
    "## Validation",
    "",
    ...description.testing.map((result) => `- ${result}`),
  ].join("\n");
}
