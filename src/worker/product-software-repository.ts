import { join } from "node:path";
import {
  repositoryFromPullRequestUrl,
  type ProductRepository,
} from "./product-workspace-resolver.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import {
  ProvisionedGitRepository,
  type PreparedRepository,
  type SoftwareRepository,
} from "./git-repository.ts";

type CreateRepository = (
  workspaceRoot: string,
  repository: ProductRepository,
) => SoftwareRepository;

export class ProductSoftwareRepository implements SoftwareRepository {
  private readonly workspaceRoot: string;
  private readonly pullRequestUrl: string | null;
  private readonly createRepository: CreateRepository;

  constructor(
    workspaceRoot: string,
    pullRequestUrl: string | null,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
    createRepository: CreateRepository = (root, repository) =>
      new ProvisionedGitRepository(
        join(root, repository),
        `https://github.com/example-org/${repository}.git`,
        "origin/main",
        commandRunner,
      ),
  ) {
    this.workspaceRoot = workspaceRoot;
    this.pullRequestUrl = pullRequestUrl;
    this.createRepository = createRepository;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    const repository = repositoryFromPullRequestUrl(this.pullRequestUrl);

    if (!repository) {
      throw new Error("Software task requires a supported product pull request URL");
    }

    if (!pullRequestBranch) {
      throw new Error("Software task with a pull request URL requires its branch");
    }

    return this.createRepository(this.workspaceRoot, repository).prepare(taskId, pullRequestBranch);
  }
}
