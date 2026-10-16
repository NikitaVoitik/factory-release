import * as v from "valibot";
import {
  SOFTWARE_REPOSITORIES,
  pullRequestUrlMatchesRepository,
  normalizePullRequestUrl,
} from "../tasks/repositories.ts";
import type { SoftwareAttemptResult } from "../persistence/workflow-store.ts";
import { readCommand } from "./codex-cloud-cli.ts";
import type { LaunchRequest } from "./local-dispatcher.ts";
import type { Task } from "../task.ts";
import { pullRequestTitle } from "../worker/software-publisher.ts";
import { softwareRepositoryTarget, type SoftwareTarget } from "../worker/software-target.ts";

const PR = v.object({
  html_url: v.string(),
  state: v.string(),
  body: v.optional(v.nullable(v.string())),
  head: v.object({
    ref: v.string(),
    sha: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u))),
    repo: v.nullable(v.object({ full_name: v.string() })),
  }),
  base: v.object({
    repo: v.object({ full_name: v.string() }),
  }),
});

/** Best effort only: no author preflight, fallback identity, ledger, or retry. */
export async function requestQaRepairReview(
  ghExecutable: string,
  publication: { readonly repository: string; readonly url: string },
): Promise<void> {
  // Reviewer policy is independent of the product repository discovery allowlist.
  const reviewer = ["client", "factory", "signaling", "extension"].includes(publication.repository)
    ? "NikitaVoitik"
    : "example-reviewer";

  if (
    /^https:\/\/github\.com\/example-org\/([A-Za-z0-9_.-]+)\/pull\/[1-9]\d*$/u.exec(
      publication.url,
    )?.[1] !== publication.repository
  ) {
    throw new Error("QA repair review publication identity is invalid");
  }

  try {
    // Shared transport bounds the actual child lifetime/output and hard-kills it.
    // GitHub owns idempotency and rejects self-review normally; never inspect authors.
    await readCommand(
      ghExecutable,
      ["pr", "edit", publication.url, "--add-reviewer", reviewer],
      "",
      16_384,
      10_000,
    );
  } catch {
    // Includes ambiguous timeout/receipt loss, not proof GitHub rejected the write.
    console.error(`qa_repair_review_request_failed ${publication.url} ${reviewer}`);

    return;
  }

  console.info(`qa_repair_review_request_succeeded ${publication.url} ${reviewer}`);
}

export async function verifiedCloudPublications(
  ghExecutable: string,
  branch: string,
): Promise<Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"]> {
  const current = await readCloudBranchPublications(ghExecutable, { branch, repositories: [] });

  return current.map(({ repository, branch: headBranch, url }) => ({
    repository,
    branch: headBranch,
    url,
  }));
}

/** The factory enforces task correlation even when Cloud supplies the PR title. */
export async function ensureCloudPublicationTitles(
  ghExecutable: string,
  publications: Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"],
  task: Task,
): Promise<void> {
  if (!task.externalId) {
    return;
  }

  for (const publication of publications) {
    // eslint-disable-next-line no-await-in-loop -- finish each verified PR before accepting the work order
    const current = await readCommand(ghExecutable, [
      "pr",
      "view",
      publication.url,
      "--json",
      "title",
    ]);

    const { title } = v.parse(v.object({ title: v.string() }), JSON.parse(current));
    const expected = pullRequestTitle(task, title);

    if (title === expected) {
      continue;
    }

    // eslint-disable-next-line no-await-in-loop -- mutate only the independently verified task PR
    await readCommand(ghExecutable, ["pr", "edit", publication.url, "--title", expected]);

    // eslint-disable-next-line no-await-in-loop -- require acknowledgement before accepting publication
    const updated = await readCommand(ghExecutable, [
      "pr",
      "view",
      publication.url,
      "--json",
      "title",
    ]);

    if (v.parse(v.object({ title: v.string() }), JSON.parse(updated)).title !== expected) {
      throw new Error("Cloud publication task title was not updated");
    }
  }
}

async function readCloudBranchPublications(ghExecutable: string, target: SoftwareTarget) {
  const publications: {
    repository: (typeof SOFTWARE_REPOSITORIES)[number];
    branch: string;
    url: string;
    headSha?: string;
    ownerTaskId?: string;
  }[] = [];

  for (const repository of SOFTWARE_REPOSITORIES) {
    const branch = softwareRepositoryTarget(target, repository).branch;

    const endpoint = `repos/example-org/${repository}/pulls?state=open&head=${encodeURIComponent(`example-org:${branch}`)}&per_page=100`;
    // eslint-disable-next-line no-await-in-loop -- validate one repository before polling the next
    const output = await readCommand(ghExecutable, ["api", "--paginate", "--slurp", endpoint]);
    const pages = v.parse(v.array(v.array(PR)), JSON.parse(output));

    for (const pr of pages.flat()) {
      if (
        pr.state !== "open" ||
        pr.head.ref !== branch ||
        pr.head.repo?.full_name !== `example-org/${repository}` ||
        pr.base.repo.full_name !== `example-org/${repository}` ||
        !pullRequestUrlMatchesRepository(repository, pr.html_url) ||
        publications.some((publication) => publication.repository === repository)
      ) {
        throw new Error("Cloud publication identity is ambiguous");
      }

      publications.push({
        repository,
        branch,
        url: normalizePullRequestUrl(repository, pr.html_url),
        headSha: pr.head.sha,
        ownerTaskId: pr.body?.match(/^Factory task: ([^\s,;]+)/mu)?.[1],
      });
    }
  }

  return publications;
}

export async function verifiedCloudBranchHeads(
  ghExecutable: string,
  branch: SoftwareTarget,
): Promise<NonNullable<LaunchRequest["softwareBranchHeads"]>> {
  const current = await readCloudBranchPublications(ghExecutable, branch);

  const heads: NonNullable<LaunchRequest["softwareBranchHeads"]>[number][] = current.map(
    (publication) => {
      if (!publication.headSha) {
        throw new Error("Cloud PR has no independently observed head");
      }

      return {
        repository: publication.repository,
        branch: publication.branch,
        url: publication.url,
        headSha: publication.headSha,
      };
    },
  );

  for (const source of branch.repositories) {
    const number = source.pullRequestUrl?.match(/\/pull\/([1-9]\d*)$/u)?.[1];

    if (!number) {
      throw new Error("Linked source PR URL is invalid");
    }

    // Pin and validate each linked source.
    const pr = v.parse(
      PR,
      JSON.parse(
        // eslint-disable-next-line no-await-in-loop -- validate each source before admitting work
        await readCommand(ghExecutable, [
          "api",
          `repos/example-org/${source.repository}/pulls/${number}`,
        ]),
      ),
    );

    if (
      pr.head.ref !== source.branch ||
      pr.head.repo?.full_name !== `example-org/${source.repository}` ||
      pr.base.repo.full_name !== `example-org/${source.repository}` ||
      pr.html_url !== source.pullRequestUrl ||
      !pr.head.sha ||
      !["open", "closed"].includes(pr.state)
    ) {
      throw new Error("Linked source PR identity is unverifiable");
    }

    const observed = heads.find((head) => head.repository === source.repository);

    if (!observed) {
      if (pr.state === "open") {
        throw new Error("Cloud original publication identity disappeared or changed");
      }

      heads.push({
        repository: source.repository,
        branch: source.branch,
        url: pr.html_url,
        headSha: pr.head.sha,
        closed: true,
      });
    } else if (observed.url !== pr.html_url && pr.state === "open") {
      throw new Error("Cloud original publication identity disappeared or changed");
    }
  }

  if (branch.taskId) {
    for (const publication of current) {
      if (branch.repositories.some((source) => source.repository === publication.repository)) {
        continue;
      }

      if (publication.ownerTaskId !== branch.taskId) {
        throw new Error(
          "Short branch already has an unrelated PR; choose a distinct task title before dispatch",
        );
      }
    }
  }

  return heads;
}

export async function verifiedCloudBranchPublications(
  ghExecutable: string,
  branch: SoftwareTarget,
  previous: NonNullable<LaunchRequest["softwareBranchHeads"]>,
): Promise<Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"]> {
  return verifiedCloudProgress(
    ghExecutable,
    await verifiedCloudBranchHeads(ghExecutable, branch),
    previous,
  );
}

/** Existing PRs only prove progress with changed descendant heads; new PRs prove publication. */
async function verifiedCloudProgress(
  ghExecutable: string,
  current: NonNullable<LaunchRequest["softwareBranchHeads"]>,
  previous: NonNullable<LaunchRequest["softwareBranchHeads"]>,
): Promise<Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"]> {
  if (
    previous.some(
      (head) =>
        !head.closed &&
        !current.some(
          (observed) =>
            head.repository === observed.repository &&
            head.branch === observed.branch &&
            head.url === observed.url,
        ),
    )
  ) {
    throw new Error("Cloud original publication identity disappeared or changed");
  }

  const progressed = new Set<string>();

  for (const head of current) {
    if (head.closed) {
      continue;
    }

    const original = previous.find((pr) => pr.repository === head.repository);

    if (!original) {
      progressed.add(head.repository);
      continue;
    }

    if (head.headSha === original.headSha) {
      continue;
    }

    // eslint-disable-next-line no-await-in-loop -- prove preservation of each pinned source head
    const output = await readCommand(ghExecutable, [
      "api",
      `repos/example-org/${head.repository}/compare/${original.headSha}...${head.headSha}`,
    ]);

    const comparison = v.parse(v.object({ status: v.string() }), JSON.parse(output));

    if (comparison.status !== "ahead") {
      throw new Error("Cloud repair overwrote or diverged from the source head");
    }

    progressed.add(head.repository);
  }

  // Unchanged historical refs remain task history, not publications by this attempt.
  return current
    .filter((head) => !head.closed && progressed.has(head.repository))
    .map(({ repository, branch, url }) => ({ repository, branch, url }));
}
