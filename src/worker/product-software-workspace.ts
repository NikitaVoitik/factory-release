import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SoftwareAgentInput } from "../dispatcher/local-software-process-launcher.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  ProvisionedGitRepository,
  type PreparedRepository,
  type SourceRepository,
} from "./git-repository.ts";

export interface SoftwareRepositoryBaseline {
  readonly head: string;
  readonly repository: PreparedRepository;
}

export interface PreparedSoftwareWorkspace {
  readonly path: string;
  readonly repositories: Readonly<Record<SoftwareRepositoryName, SoftwareRepositoryBaseline>>;
}

export interface SoftwareWorkspace {
  prepare(input: SoftwareAgentInput): Promise<PreparedSoftwareWorkspace>;
  changed(workspace: PreparedSoftwareWorkspace): Promise<readonly SoftwareRepositoryName[]>;
}

type RepositorySet = Readonly<Record<SoftwareRepositoryName, SourceRepository>>;

export class ProductSoftwareWorkspace implements SoftwareWorkspace {
  private readonly path: string;
  private readonly repositories: RepositorySet;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    path: string,
    repositories: RepositorySet,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.path = path;
    this.repositories = repositories;
    this.commandRunner = commandRunner;
  }

  async prepare(input: SoftwareAgentInput): Promise<PreparedSoftwareWorkspace> {
    await mkdir(this.path, { recursive: true });

    const entries = await Promise.all(
      SOFTWARE_REPOSITORIES.map(async (name) => {
        const pullRequest = startingPullRequest(name, input.request.task.pullRequests);

        const repository = pullRequest
          ? await this.repositories[name].prepare(
              input.request.task.id,
              pullRequest.branch,
              pullRequest.url,
            )
          : await this.repositories[name].prepareBase(input.request.task.id);

        const head = await this.readGit(repository.path, ["rev-parse", "HEAD"]);

        return [name, { head, repository }] as const;
      }),
    );

    const repositories = Object.fromEntries(entries);

    return {
      path: this.path,
      repositories: repositoryRecord((name) => {
        const baseline = repositories[name];

        if (!baseline) {
          throw new Error(`Software workspace did not prepare ${name}`);
        }

        return baseline;
      }),
    };
  }

  async changed(workspace: PreparedSoftwareWorkspace): Promise<readonly SoftwareRepositoryName[]> {
    const changed = await Promise.all(
      SOFTWARE_REPOSITORIES.map(async (name) => {
        const baseline = workspace.repositories[name];
        const head = await this.readGit(baseline.repository.path, ["rev-parse", "HEAD"]);

        const status = await this.readGit(baseline.repository.path, [
          "status",
          "--porcelain",
          "--untracked-files=all",
        ]);

        return head !== baseline.head || status ? name : null;
      }),
    );

    return changed.filter((name): name is SoftwareRepositoryName => name !== null);
  }

  private async readGit(path: string, args: readonly string[]): Promise<string> {
    const output = await this.commandRunner.read("git", ["-C", path, ...args], "");

    if (output === null) {
      throw new Error(`Git command failed: git -C ${path} ${args.join(" ")}`);
    }

    return output;
  }
}

function startingPullRequest(
  repository: SoftwareRepositoryName,
  pullRequests: SoftwareAgentInput["request"]["task"]["pullRequests"],
): (typeof pullRequests)[number] | null {
  const matching = pullRequests.filter((pullRequest) => pullRequest.repository === repository);
  const published = matching.findLast((pullRequest) => pullRequest.published);

  return published ?? matching.at(-1) ?? null;
}

export function createProductSoftwareWorkspace(
  workspaceRoot: string,
  commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
): ProductSoftwareWorkspace {
  const repositories = repositoryRecord(
    (name) =>
      new ProvisionedGitRepository(
        join(workspaceRoot, name),
        `https://github.com/example-org/${name}.git`,
        "origin/main",
        commandRunner,
      ),
  );

  return new ProductSoftwareWorkspace(workspaceRoot, repositories, commandRunner);
}

export async function withPrivateSoftwareWorkspace<Result>(
  root: string,
  run: (path: string) => Promise<Result>,
): Promise<Result> {
  await mkdir(root, { recursive: true });
  const path = await mkdtemp(join(root, "attempt-"));

  try {
    return await run(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

function repositoryRecord<Value>(
  value: (name: SoftwareRepositoryName) => Value,
): Record<SoftwareRepositoryName, Value> {
  return {
    client: value("client"),
    server: value("server"),
    parser: value("parser"),
    "social-data-package": value("social-data-package"),
    admin_pannel: value("admin_pannel"),
    extension: value("extension"),
    signaling: value("signaling"),
    lambdas: value("lambdas"),
    viral_scraper: value("viral_scraper"),
  };
}
