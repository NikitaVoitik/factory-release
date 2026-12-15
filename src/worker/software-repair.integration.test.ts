import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import { GitHubSoftwarePublisher } from "./software-publisher.ts";

it.each([
  "merged-source",
  "existing-open-pr",
  "concurrent",
  "wrong-checkout",
  "foreign-push",
  "wrong-repository",
  "unchanged-pr-head",
  "unavailable-pr-observation",
  "ambiguous-pr-observation",
])("publishes task-correlated QA fixes safely for %s work", async (scenario) => {
  const concurrent = scenario === "concurrent";
  const existingPr = scenario === "existing-open-pr";
  const wrongCheckout = scenario.endsWith("wrong-checkout");
  const foreignPush = scenario.endsWith("foreign-push");
  const unchangedHead = scenario.endsWith("unchanged-pr-head");
  const wrongRepository = scenario === "wrong-repository";
  const unavailableObservation = scenario === "unavailable-pr-observation";
  const ambiguousObservation = scenario === "ambiguous-pr-observation";
  const branch = "feature/original-task";
  const root = await mkdtemp(join(tmpdir(), "factory-repair-git-"));
  const git = new SpawnCommandRunner();
  const remote = join(root, "remote.git");
  const foreignRemote = join(root, "foreign.git");
  const path = join(root, "client");
  const human = join(root, "human");

  const run = async (...args: string[]) => {
    if (!(await git.run("git", args, ""))) {
      throw new Error("fixture git command failed");
    }
  };

  try {
    await run("init", "--bare", remote);
    await run("init", "--bare", foreignRemote);
    await run("clone", remote, path);
    await run("-C", path, "config", "user.email", "fixture@example.invalid");
    await run("-C", path, "config", "user.name", "Synthetic fixture");
    await run("-C", path, "checkout", "-b", branch);
    await writeFile(join(path, "original.txt"), "original author work\n");
    await run("-C", path, "add", ".");
    await run("-C", path, "commit", "-m", "original task");
    await run("-C", path, "push", "-u", "origin", branch);
    const baseline = await git.read("git", ["-C", path, "rev-parse", "HEAD"], "");

    if (!baseline) {
      throw new Error("Fixture has no baseline commit");
    }

    if (concurrent) {
      await run("clone", "--branch", branch, remote, human);
      await run("-C", human, "config", "user.email", "fixture@example.invalid");
      await run("-C", human, "config", "user.name", "Synthetic human");
      await writeFile(join(human, "human.txt"), "new human work\n");
      await run("-C", human, "add", ".");
      await run("-C", human, "commit", "-m", "human update");
      await run("-C", human, "push");
    }

    await writeFile(join(path, "repair.txt"), "QA fix\n");

    if (wrongCheckout) {
      await run("-C", path, "checkout", "-b", "unrelated");
    }

    if (foreignPush) {
      await run("-C", path, "config", "remote.origin.pushurl", foreignRemote);
    }

    const pr = {
      html_url: "https://github.com/example-org/client/pull/8",
      state: "open",
      head: { ref: branch, repo: { full_name: "example-org/client" } },
      base: { repo: { full_name: "example-org/client" } },
    };

    const githubCalls: string[] = [];
    const publications: string[] = [];

    const runner: OutputCommandRunner = {
      async run(executable, args, input) {
        if (executable === "gh") {
          githubCalls.push(args.join(" "));

          return true;
        }

        return git.run(executable, args, input);
      },
      async read(executable, args, input) {
        if (executable === "gh") {
          githubCalls.push(args.join(" "));

          if (args[0] === "api") {
            if (args[1] === "repos/example-org/client/pulls/7") {
              return JSON.stringify({
                ...pr,
                html_url: request.task.pullRequests[0]?.url,
                state: "closed",
                merged: true,
                head: { ...pr.head, ref: "feature/original-task", sha: baseline },
              });
            }

            const sha = unchangedHead
              ? baseline
              : await git.read("git", ["--git-dir", remote, "rev-parse", branch], "");

            return JSON.stringify({ ...pr, head: { ...pr.head, sha } });
          }

          if (args.includes("list")) {
            return unavailableObservation
              ? null
              : JSON.stringify(
                  ambiguousObservation
                    ? [
                        { url: pr.html_url },
                        { url: "https://github.com/example-org/client/pull/9" },
                      ]
                    : existingPr
                      ? [{ url: pr.html_url }]
                      : [],
                );
          }

          return pr.html_url;
        }

        if (args.includes("get-url")) {
          const urls = await git.read(executable, args, input);

          return (
            urls
              ?.split("\n")
              .map((url) =>
                url === remote
                  ? `https://github.com/example-org/${wrongRepository ? "server" : "client"}.git`
                  : url === foreignRemote
                    ? "https://github.com/other/client.git"
                    : url,
              )
              .join("\n") ?? null
          );
        }

        return git.read(executable, args, input);
      },
    };

    const request = repairRequest();

    const published = new GitHubSoftwarePublisher(runner, async (publication) => {
      publications.push(publication.url);
    }).publish(
      [
        {
          name: "client",
          head: baseline,
          repository: { path, branch },
          description: { summary: "Fixed QA", testing: ["synthetic check passed"] },
        },
      ],
      request.task,
      request,
    );

    const receipt = await published.then(
      (result) => result,
      (error: Error) => ({ error: error.message.split(":")[0] }),
    );

    expect(receipt).toEqual(
      concurrent
        ? { error: "Remote branch changed outside this task workspace" }
        : wrongCheckout
          ? { error: "Software checkout no longer matches task target branch" }
          : foreignPush
            ? { error: "Publication push destination does not match task repository" }
            : wrongRepository
              ? { error: "Publication repository does not match task target" }
              : unchangedHead
                ? { error: "Published PR head does not match pushed commit" }
                : unavailableObservation
                  ? { error: "Unable to observe open task pull requests" }
                  : ambiguousObservation
                    ? { error: "Task publication identity is ambiguous" }
                    : {
                        publications: [{ repository: "client", branch, url: pr.html_url }],
                      },
    );
    expect(
      await git.run(
        "git",
        ["--git-dir", remote, "merge-base", "--is-ancestor", baseline, branch],
        "",
      ),
    ).toBe(true);
    expect(await git.read("git", ["--git-dir", remote, "ls-tree", "--name-only", branch], "")).toBe(
      concurrent
        ? "human.txt\noriginal.txt"
        : wrongCheckout ||
            foreignPush ||
            wrongRepository ||
            unavailableObservation ||
            ambiguousObservation
          ? "original.txt"
          : "original.txt\nrepair.txt",
    );
    expect(await git.read("git", ["--git-dir", remote, "rev-parse", branch], "")).toBe(
      unavailableObservation || ambiguousObservation
        ? baseline
        : await git.read("git", ["-C", concurrent ? human : path, "rev-parse", "HEAD"], ""),
    );

    expect(githubCalls.some((call) => call.startsWith("pr create"))).toBe(
      !existingPr &&
        !wrongCheckout &&
        !foreignPush &&
        !wrongRepository &&
        !concurrent &&
        !unavailableObservation &&
        !ambiguousObservation,
    );
    expect(githubCalls.some((call) => call.startsWith(`pr edit ${pr.html_url} `))).toBe(existingPr);
    expect(
      await git.read(
        "git",
        ["--git-dir", remote, "for-each-ref", "--format=%(refname)", "refs/heads"],
        "",
      ),
    ).toBe(`refs/heads/${branch}`);
    expect(
      await git.read(
        "git",
        ["--git-dir", foreignRemote, "for-each-ref", "--format=%(refname)", "refs/heads"],
        "",
      ),
    ).toBe("");
    expect(publications).toEqual(scenario === "merged-source" || existingPr ? [pr.html_url] : []);

    const artifactDirectory = join(process.cwd(), "artifacts", "software-repair");

    await mkdir(artifactDirectory, { recursive: true });
    await writeFile(
      join(artifactDirectory, `${scenario}.json`),
      JSON.stringify(
        {
          scenario,
          taskBranch: branch,
          historicalSource: {
            url: request.task.pullRequests[0]?.url,
            state: "closed",
            merged: true,
          },
          publication: receipt,
          progress: publications,
          githubCalls,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function repairRequest(): LaunchRequest {
  return {
    attemptId: "repair-1",
    claim: {
      id: "q1",
      claimId: "c1",
      taskId: "task-1",
      workType: "software",
      status: "claimed",
      taskVersion: 2,
      createdAt: "2026-01-01",
      claimedAt: "2026-01-01",
      consumedAt: null,
    },
    task: {
      id: "task-1",
      source: "cli",
      sourceId: null,
      externalId: null,
      title: "QA fix",
      summary: null,
      description: "Fix failed QA",
      taskTypes: [],
      pullRequests: [
        {
          repository: "client",
          branch: "feature/original-task",
          url: "https://github.com/example-org/client/pull/7",
          published: true,
        },
      ],
      state: "implementing",
      version: 2,
      queueEntry: null,
      activeAttempt: null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    },
    qaReport: {
      outcome: "blocked",
      summary: "Repair",
      blockingReason: "Failed",
      checks: [],
      repositories: [],
      evidencePackage: { status: "unavailable", warnings: [] },
    },
  };
}
