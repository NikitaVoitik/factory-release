import * as v from "valibot";
import { SOFTWARE_REPOSITORIES, pullRequestUrlMatchesRepository } from "../tasks/repositories.ts";
import type { SoftwareAttemptResult } from "../persistence/workflow-store.ts";
import { readCommand } from "./codex-cloud-cli.ts";

const PR = v.object({
  html_url: v.string(),
  state: v.string(),
  head: v.object({
    ref: v.string(),
    repo: v.nullable(v.object({ full_name: v.string() })),
  }),
  base: v.object({
    repo: v.object({ full_name: v.string() }),
  }),
});

export async function verifiedCloudPublications(
  ghExecutable: string,
  branch: string,
): Promise<Extract<SoftwareAttemptResult, { outcome: "prepped" }>["publications"]> {
  const publications: {
    repository: (typeof SOFTWARE_REPOSITORIES)[number];
    branch: string;
    url: string;
  }[] = [];

  for (const repository of SOFTWARE_REPOSITORIES) {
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

      publications.push({ repository, branch, url: pr.html_url });
    }
  }

  return publications;
}
