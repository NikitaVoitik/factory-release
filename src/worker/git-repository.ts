import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";

const FACTORY_REPOSITORY_MARKER = "product-factory-worker";

export interface PreparedRepository {
  readonly branch: string;
  readonly path: string;
}

export interface SoftwareRepository {
  prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository>;
}

export interface SourceRepository extends SoftwareRepository {
  prepareBase(taskId: string): Promise<PreparedRepository>;
}

export interface QaSourceRepository extends SourceRepository {
  prepareCleanMain(): Promise<PreparedRepository>;
}

export class DedicatedGitRepository implements SourceRepository {
  private readonly path: string;
  private readonly baseRef: string;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    path: string,
    baseRef: string,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.path = path;
    this.baseRef = baseRef;
    this.commandRunner = commandRunner;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    return this.prepareBranch(taskId, pullRequestBranch, true);
  }

  async prepareBase(taskId: string): Promise<PreparedRepository> {
    return this.prepareBranch(taskId, null, false);
  }

  async prepareCleanMain(): Promise<PreparedRepository> {
    await requireFactoryMarker(this.path);
    await this.requireGithubHttpsOrigin();
    await this.runGit(["-C", this.path, "reset", "--hard", "HEAD"]);
    await this.runGit(["-C", this.path, "clean", "-ffdx"]);
    await this.runGit(["-C", this.path, "fetch", "origin", "--prune"]);
    await this.runGit(["-C", this.path, "checkout", "-B", "main", this.baseRef]);

    return { branch: "main", path: this.path };
  }

  private async prepareBranch(
    taskId: string,
    pullRequestBranch: string | null,
    continueFactoryBranch: boolean,
  ): Promise<PreparedRepository> {
    await requireFactoryMarker(this.path);

    const branch = pullRequestBranch ?? taskBranch(taskId);

    if (
      pullRequestBranch &&
      !(await this.commandRunner.run("git", ["check-ref-format", "--branch", branch], ""))
    ) {
      throw new Error(`Connected pull request branch is invalid: ${branch}`);
    }

    await this.requireGithubHttpsOrigin();
    await this.runGit(["-C", this.path, "reset", "--hard", "HEAD"]);
    await this.runGit(["-C", this.path, "clean", "-ffdx"]);
    await this.runGit(["-C", this.path, "fetch", "origin", "--prune"]);

    const remoteBranch = `refs/remotes/origin/${branch}`;

    const branchExists =
      continueFactoryBranch &&
      (await this.commandRunner.run(
        "git",
        ["-C", this.path, "show-ref", "--verify", "--quiet", remoteBranch],
        "",
      ));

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

  private async requireGithubHttpsOrigin(): Promise<void> {
    const args = ["-C", this.path, "config", "--get", "remote.origin.url"];
    const remoteUrl = await this.commandRunner.read("git", args, "");

    if (remoteUrl === null) {
      throw new Error(`Git repository preparation failed: git ${args.join(" ")}`);
    }

    const httpsUrl = githubHttpsRemote(remoteUrl);

    if (httpsUrl !== remoteUrl) {
      await this.runGit(["-C", this.path, "remote", "set-url", "origin", httpsUrl]);
    }
  }
}

export class ProvisionedGitRepository implements SourceRepository {
  private readonly path: string;
  private readonly remoteUrl: string;
  private readonly repository: DedicatedGitRepository;
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    path: string,
    remoteUrl: string,
    baseRef: string,
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.path = path;
    this.remoteUrl = githubHttpsRemote(remoteUrl);
    this.repository = new DedicatedGitRepository(path, baseRef, commandRunner);
    this.commandRunner = commandRunner;
  }

  async prepare(taskId: string, pullRequestBranch: string | null): Promise<PreparedRepository> {
    await this.provision();

    return this.repository.prepare(taskId, pullRequestBranch);
  }

  async prepareBase(taskId: string): Promise<PreparedRepository> {
    await this.provision();

    return this.repository.prepareBase(taskId);
  }

  async prepareCleanMain(): Promise<PreparedRepository> {
    await this.provision();

    return this.repository.prepareCleanMain();
  }

  private async provision(): Promise<void> {
    if (!(await pathExists(join(this.path, ".git")))) {
      await mkdir(dirname(this.path), { recursive: true });

      if (
        !(await this.commandRunner.run(
          "git",
          ["clone", "--origin", "origin", this.remoteUrl, this.path],
          "",
        ))
      ) {
        throw new Error(`Git repository provisioning failed: ${this.remoteUrl}`);
      }

      await writeFile(join(this.path, ".git", FACTORY_REPOSITORY_MARKER), "");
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

export function githubHttpsRemote(remoteUrl: string): string {
  const sshPath =
    /^git@github\.com:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/u.exec(remoteUrl)?.[1] ??
    /^ssh:\/\/git@github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/u.exec(remoteUrl)?.[1];

  const httpsPath = /^https:\/\/github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/u.exec(
    remoteUrl,
  )?.[1];

  const repositoryPath = sshPath ?? httpsPath;

  if (!repositoryPath) {
    throw new Error(`Origin must be an SSH or HTTPS GitHub repository: ${remoteUrl}`);
  }

  const pathWithSuffix = repositoryPath.endsWith(".git") ? repositoryPath : `${repositoryPath}.git`;

  return `https://github.com/${pathWithSuffix}`;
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);

    return true;
  } catch {
    return false;
  }
}
