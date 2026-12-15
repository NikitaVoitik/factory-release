import * as v from "valibot";
import type { Task } from "../task.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import { normalizePullRequestUrl, pullRequestUrlMatchesRepository } from "../tasks/repositories.ts";
import { githubOrganization } from "../organization-settings.ts";

const PR = v.object({
  html_url: v.string(),
  state: v.string(),
  head: v.object({
    ref: v.string(),
    sha: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/u)),
    repo: v.nullable(v.object({ full_name: v.string() })),
  }),
  base: v.object({ repo: v.object({ full_name: v.string() }) }),
});

/** Verify live identity before checkout/publication and again before completion. */
export async function verifySoftwarePullRequest(
  runner: OutputCommandRunner,
  target: Task["pullRequests"][number],
  expectedHeadSha?: string,
): Promise<void> {
  const url = normalizePullRequestUrl(target.repository, target.url);

  const number = url.slice(url.lastIndexOf("/") + 1);

  const output = await runner.read(
    "gh",
    ["api", `repos/${githubOrganization()}/${target.repository}/pulls/${number}`],
    "",
  );

  const parsed = output ? v.safeParse(v.pipe(v.string(), v.parseJson(), PR), output) : null;

  if (
    !parsed?.success ||
    parsed.output.state !== "open" ||
    !pullRequestUrlMatchesRepository(target.repository, parsed.output.html_url) ||
    normalizePullRequestUrl(target.repository, parsed.output.html_url) !== url ||
    parsed.output.head.ref !== target.branch ||
    parsed.output.head.repo?.full_name !== `${githubOrganization()}/${target.repository}` ||
    parsed.output.base.repo.full_name !== `${githubOrganization()}/${target.repository}`
  ) {
    throw new Error(
      `Published PR is not verifiable as open on the task repository and branch: ${target.url}`,
    );
  }

  if (expectedHeadSha && parsed.output.head.sha !== expectedHeadSha) {
    throw new Error(
      `Published PR head does not match pushed commit: ${target.url}; inspect the task branch before recovery.`,
    );
  }
}
