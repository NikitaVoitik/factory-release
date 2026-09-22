import { dirname, join } from "node:path";
import type { QaWorkerProcessInput } from "../dispatcher/local-qa-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  ProvisionedGitRepository,
  type PreparedRepository,
  type SourceRepository,
} from "./git-repository.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";

export const PRODUCT_REPOSITORIES = SOFTWARE_REPOSITORIES;

export type ProductRepository = SoftwareRepositoryName;

export interface PreparedQaWorkspaces {
  readonly agentPath: string;
  readonly repositories: Partial<Record<ProductRepository, PreparedRepository>>;
}

export interface QaWorkspaceResolver {
  prepare(input: QaWorkerProcessInput): Promise<PreparedQaWorkspaces>;
}

type RepositorySet = Readonly<Record<ProductRepository, SourceRepository>>;

export class ProductWorkspaceResolver implements QaWorkspaceResolver {
  private readonly repositories: RepositorySet;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    repositories: RepositorySet,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.repositories = repositories;
    this.commandRunner = commandRunner;
  }

  async prepare(input: QaWorkerProcessInput): Promise<PreparedQaWorkspaces> {
    const { task } = input.request;
    const selected = new Set<ProductRepository>();

    const publishedBranches = new Map(
      task.pullRequests
        .filter((pullRequest) => pullRequest.published)
        .map((pullRequest) => [pullRequest.repository, pullRequest.branch]),
    );

    if (input.runtimeSelection.client === "local") {
      selected.add("client");
    }

    if (input.runtimeSelection.backend === "local") {
      selected.add("server");
      selected.add("parser");
      selected.add("social-data-package");
    }

    for (const repository of publishedBranches.keys()) {
      selected.add(repository);
    }

    if (selected.size === 0) {
      selected.add("client");
    }

    const prepared: Partial<Record<ProductRepository, PreparedRepository>> = {};

    const preparedEntries = await Promise.all(
      PRODUCT_REPOSITORIES.flatMap((repositoryName) =>
        selected.has(repositoryName)
          ? [
              (publishedBranches.has(repositoryName)
                ? this.repositories[repositoryName].prepare(
                    task.id,
                    publishedBranches.get(repositoryName) ?? null,
                  )
                : this.repositories[repositoryName].prepareBase(task.id)
              ).then((repository) => [repositoryName, repository] as const),
            ]
          : [],
      ),
    );

    for (const [repositoryName, repository] of preparedEntries) {
      prepared[repositoryName] = repository;
    }

    if (input.runtimeSelection.client === "local") {
      await this.runSetup(
        "pnpm",
        ["install", "--frozen-lockfile"],
        requiredPath(prepared, "client"),
      );
    }

    if (input.runtimeSelection.backend === "local") {
      await this.prepareLocalBackend(prepared);
    }

    const firstRepository = Object.values(prepared)[0];
    const agentPath = firstRepository ? dirname(firstRepository.path) : undefined;

    if (!agentPath) {
      throw new Error("QA workspace resolver did not prepare an agent workspace");
    }

    return { agentPath, repositories: prepared };
  }

  private async prepareLocalBackend(
    prepared: Partial<Record<ProductRepository, PreparedRepository>>,
  ): Promise<void> {
    const socialPath = requiredPath(prepared, "social-data-package");
    const serverPath = requiredPath(prepared, "server");
    const parserPath = requiredPath(prepared, "parser");

    await this.runSetup("npm", ["ci"], socialPath);
    await this.runSetup("npm", ["run", "build"], socialPath);
    await this.runSetup("npm", ["ci"], serverPath);
    await this.runSetup(
      "npm",
      ["install", "--no-save", "--package-lock=false", socialPath],
      serverPath,
    );
    await this.runSetup("npm", ["ci"], parserPath);
    await this.runSetup(
      "npm",
      ["install", "--no-save", "--package-lock=false", socialPath],
      parserPath,
    );
  }

  private async runSetup(executable: string, args: readonly string[], cwd: string): Promise<void> {
    const cwdArgs = executable === "pnpm" ? ["--dir", cwd] : ["--prefix", cwd];

    if (!(await this.commandRunner.run(executable, [...cwdArgs, ...args], ""))) {
      throw new Error(`QA workspace setup failed: ${executable} ${args.join(" ")} in ${cwd}`);
    }
  }
}

export function createProductWorkspaceResolver(
  workspaceRoot: string,
  commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
): ProductWorkspaceResolver {
  const repository = (name: ProductRepository) =>
    new ProvisionedGitRepository(
      join(workspaceRoot, name),
      `https://github.com/example-org/${name}.git`,
      "origin/main",
      commandRunner,
    );

  const repositories: RepositorySet = {
    client: repository("client"),
    server: repository("server"),
    parser: repository("parser"),
    "social-data-package": repository("social-data-package"),
    admin_pannel: repository("admin_pannel"),
    extension: repository("extension"),
    signaling: repository("signaling"),
    lambdas: repository("lambdas"),
    viral_scraper: repository("viral_scraper"),
  };

  return new ProductWorkspaceResolver(repositories, commandRunner);
}

export function repositoryFromPullRequestUrl(
  pullRequestUrl: string | null,
): ProductRepository | null {
  if (!pullRequestUrl) {
    return null;
  }

  const match =
    /^https:\/\/github\.com\/example-org\/(client|server|parser|social-data-package)\/pull\/\d+\/?$/u.exec(
      pullRequestUrl,
    );

  if (!match?.[1]) {
    throw new Error(`Unsupported product pull request URL: ${pullRequestUrl}`);
  }

  switch (match[1]) {
    case "client":
    case "server":
    case "parser":
    case "social-data-package":
      return match[1];
    default:
      throw new Error(`Unsupported product pull request URL: ${pullRequestUrl}`);
  }
}

function requiredPath(
  prepared: Partial<Record<ProductRepository, PreparedRepository>>,
  repository: ProductRepository,
): string {
  const path = prepared[repository]?.path;

  if (!path) {
    throw new Error(`QA workspace was not prepared for ${repository}`);
  }

  return path;
}
