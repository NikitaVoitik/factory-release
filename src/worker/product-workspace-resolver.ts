import { dirname, join } from "node:path";
import type { QaAgentInput } from "../dispatcher/local-qa-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  ProvisionedGitRepository,
  type PreparedRepository,
  type QaSourceRepository,
} from "./git-repository.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";
import { githubOrganizationUrl } from "../organization-settings.ts";

export const PRODUCT_REPOSITORIES = SOFTWARE_REPOSITORIES;

export type ProductRepository = SoftwareRepositoryName;

export interface PreparedQaWorkspaces {
  readonly agentPath: string;
  readonly repositories: Partial<Record<ProductRepository, PreparedRepository>>;
}

export interface QaWorkspaceResolver {
  prepare(input?: QaAgentInput): Promise<PreparedQaWorkspaces>;
}

type RepositorySet = Readonly<Record<ProductRepository, QaSourceRepository>>;

export class ProductWorkspaceResolver implements QaWorkspaceResolver {
  private readonly repositories: RepositorySet;

  constructor(repositories: RepositorySet) {
    this.repositories = repositories;
  }

  async prepare(): Promise<PreparedQaWorkspaces> {
    const prepared: Partial<Record<ProductRepository, PreparedRepository>> = {};

    const preparedEntries = await Promise.all(
      PRODUCT_REPOSITORIES.map(async (repositoryName) => {
        const repository = await this.repositories[repositoryName].prepareCleanMain();

        return [repositoryName, repository] as const;
      }),
    );

    for (const [repositoryName, repository] of preparedEntries) {
      prepared[repositoryName] = repository;
    }

    const agentPath = dirname(requiredPath(prepared, PRODUCT_REPOSITORIES[0]));

    return { agentPath, repositories: prepared };
  }
}

export function createProductWorkspaceResolver(
  workspaceRoot: string,
  commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
): ProductWorkspaceResolver {
  const repository = (name: ProductRepository) =>
    new ProvisionedGitRepository(
      join(workspaceRoot, name),
      `${githubOrganizationUrl()}${name}.git`,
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
    "product-landing": repository("product-landing"),
  };

  return new ProductWorkspaceResolver(repositories);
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
