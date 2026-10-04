import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SoftwareAgentInput } from "../dispatcher/local-software-process-launcher.ts";
import { SOFTWARE_REPOSITORIES } from "../tasks/repositories.ts";
import {
  ProductSoftwareWorkspace,
  withPrivateSoftwareWorkspace,
  type SoftwareRepositoryBaseline,
} from "./product-software-workspace.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { PreparedRepository, SourceRepository } from "./git-repository.ts";

describe("ProductSoftwareWorkspace", () => {
  it.each(["implementing", "qa_failed"] as const)(
    "prepares %s on each original linked PR branch instead of a new task branch",
    async (state) => {
      const repositories = recordingRepositories();

      const runner = new GitStateRunner(
        Object.fromEntries(
          SOFTWARE_REPOSITORIES.map((name) => [`/workspace/${name}`, ["base", ""]]),
        ),
      );

      const workspace = new ProductSoftwareWorkspace(".", repositories, runner);

      const request = input([
        {
          repository: "client",
          branch: "older-client",
          url: "https://github.com/example-org/client/pull/41",
        },
        {
          repository: "server",
          branch: "original-server",
          url: "https://github.com/example-org/server/pull/42",
        },
      ]);

      const prepared = await workspace.prepare({
        ...request,
        request: { ...request.request, task: { ...request.request.task, state } },
      });

      expect(Object.keys(prepared.repositories)).toEqual(SOFTWARE_REPOSITORIES);
      expect(repositories.client.prepareRequests).toEqual([
        {
          taskId: "change-products",
          pullRequestBranch: "older-client",
          pullRequestUrl: "https://github.com/example-org/client/pull/41",
          createNewBranch: false,
        },
      ]);
      expect(repositories.server.prepareRequests).toEqual([
        {
          taskId: "change-products",
          pullRequestBranch: "original-server",
          pullRequestUrl: "https://github.com/example-org/server/pull/42",
          createNewBranch: false,
        },
      ]);
      expect(SOFTWARE_REPOSITORIES.map((name) => prepared.repositories[name].head)).toEqual(
        SOFTWARE_REPOSITORIES.map(() => "base"),
      );
    },
  );

  it("continues an immutable reservation on its existing factory branch", async () => {
    const repositories = recordingRepositories();

    const runner = new GitStateRunner(
      Object.fromEntries(SOFTWARE_REPOSITORIES.map((name) => [`/workspace/${name}`, ["base", ""]])),
    );

    const request = input([]);
    await new ProductSoftwareWorkspace(".", repositories, runner).prepare({
      ...request,
      request: { ...request.request, softwareBranch: "factory/already-reserved" },
    });
    expect(repositories.server.prepareRequests[0]).toMatchObject({
      pullRequestBranch: "factory/already-reserved",
      createNewBranch: false,
    });
  });

  it("detects HEAD, index, tracked, and untracked changes while ignoring clean repositories", async () => {
    const repositories = recordingRepositories();

    const runner = new GitStateRunner({
      "/workspace/client": ["changed-head", ""],
      "/workspace/server": ["base", "M  staged.ts"],
      "/workspace/parser": ["base", " M tracked.ts"],
      "/workspace/social-data-package": ["base", "?? untracked.ts"],
      "/workspace/admin_pannel": ["base", ""],
      "/workspace/extension": ["base", ""],
      "/workspace/signaling": ["base", ""],
      "/workspace/lambdas": ["base", ""],
      "/workspace/viral_scraper": ["base", ""],
    });

    const workspace = new ProductSoftwareWorkspace("/workspace", repositories, runner);

    const baselines = softwareBaselines();

    await expect(
      workspace.changed({ path: "/workspace", repositories: baselines }),
    ).resolves.toEqual(["client", "server", "parser", "social-data-package"]);
  });

  it("gives consecutive jobs private workspaces and removes each one, including failed jobs", async () => {
    const root = await mkdtemp(join(tmpdir(), "factory-software-jobs-"));

    try {
      const first = await withPrivateSoftwareWorkspace(root, async (path) => {
        expect((await stat(path)).mode & 0o777).toBe(0o700);
        await writeFile(join(path, "job-A-only"), "synthetic marker");

        return path;
      });

      expect(await readdir(root)).toEqual([]);

      const second = await withPrivateSoftwareWorkspace(root, async (path) => {
        expect(path).not.toBe(first);
        expect(await readdir(path)).toEqual([]);
        await writeFile(join(path, "job-B-only"), "synthetic marker");

        return path;
      });

      expect(second).not.toBe(first);
      expect(await readdir(root)).toEqual([]);

      await expect(
        withPrivateSoftwareWorkspace(root, async (path) => {
          await writeFile(join(path, "failed-job-only"), "synthetic marker");
          throw new Error("agent failed");
        }),
      ).rejects.toThrow("agent failed");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function recordingRepositories(): Record<
  (typeof SOFTWARE_REPOSITORIES)[number],
  RecordingRepository
> {
  return {
    client: new RecordingRepository("/workspace/client"),
    server: new RecordingRepository("/workspace/server"),
    parser: new RecordingRepository("/workspace/parser"),
    "social-data-package": new RecordingRepository("/workspace/social-data-package"),
    admin_pannel: new RecordingRepository("/workspace/admin_pannel"),
    extension: new RecordingRepository("/workspace/extension"),
    signaling: new RecordingRepository("/workspace/signaling"),
    lambdas: new RecordingRepository("/workspace/lambdas"),
    viral_scraper: new RecordingRepository("/workspace/viral_scraper"),
  };
}

function softwareBaselines(): Record<
  (typeof SOFTWARE_REPOSITORIES)[number],
  SoftwareRepositoryBaseline
> {
  return {
    client: baseline("client"),
    server: baseline("server"),
    parser: baseline("parser"),
    "social-data-package": baseline("social-data-package"),
    admin_pannel: baseline("admin_pannel"),
    extension: baseline("extension"),
    signaling: baseline("signaling"),
    lambdas: baseline("lambdas"),
    viral_scraper: baseline("viral_scraper"),
  };
}

function baseline(name: string): SoftwareRepositoryBaseline {
  return {
    head: "base",
    repository: { branch: "factory/task-1", path: `/workspace/${name}` },
  };
}

class RecordingRepository implements SourceRepository {
  readonly baseRequests: string[] = [];
  readonly prepareRequests: {
    readonly taskId: string;
    readonly pullRequestBranch: string | null;
    readonly pullRequestUrl?: string;
    readonly createNewBranch: boolean;
  }[] = [];

  constructor(private readonly path: string) {}

  async prepare(
    taskId: string,
    pullRequestBranch: string | null,
    pullRequestUrl?: string,
    createNewBranch = false,
  ): Promise<PreparedRepository> {
    this.prepareRequests.push({ taskId, pullRequestBranch, pullRequestUrl, createNewBranch });

    return { branch: pullRequestBranch ?? "factory/task-1", path: this.path };
  }

  async prepareBase(taskId: string): Promise<PreparedRepository> {
    this.baseRequests.push(taskId);

    return { branch: "factory/task-1", path: this.path };
  }
}

class GitStateRunner implements OutputCommandRunner {
  constructor(
    private readonly states: Readonly<Record<string, readonly [head: string, status: string]>>,
  ) {}

  async run(): Promise<boolean> {
    return true;
  }

  async read(_executable: string, args: readonly string[]): Promise<string> {
    if (_executable === "gh") {
      return JSON.stringify({
        html_url: "https://github.com/example-org/client/pull/40",
        state: "open",
        head: {
          ref: "factory/task-1",
          sha: "a".repeat(40),
          repo: { full_name: "example-org/client" },
        },
        base: { repo: { full_name: "example-org/client" } },
      });
    }

    if (args.includes("ls-remote")) {
      return "base refs/heads/factory/task-1";
    }

    const state = this.states[args[1] ?? ""];

    if (!state) {
      return "";
    }

    return args[2] === "rev-parse" ? state[0] : state[1];
  }
}

function input(
  pullRequests: SoftwareAgentInput["request"]["task"]["pullRequests"] = [],
): SoftwareAgentInput {
  return {
    request: {
      attemptId: "attempt-1",
      claim: {
        id: "queue-1",
        taskId: "task-1",
        workType: "software",
        status: "claimed",
        claimId: "claim-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        claimedAt: "2026-01-01T00:00:01.000Z",
        consumedAt: null,
        taskVersion: 1,
      },
      task: {
        id: "task-1",
        source: "cli",
        sourceId: null,
        externalId: null,
        title: "Change products",
        summary: null,
        description: "Change all necessary products.",
        complexity: "S",
        taskTypes: [],
        pullRequests,
        state: "implementing",
        version: 2,
        queueEntry: null,
        activeAttempt: {
          id: "attempt-1",
          workType: "software",
          queueEntryId: "queue-1",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
    },
    resultUrls: { failed: "http://factory/failed", prepped: "http://factory/prepped" },
  };
}
