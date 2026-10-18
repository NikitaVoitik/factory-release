import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";

export interface SoftwareTarget {
  readonly branch: string;
  readonly taskId?: string;
  readonly repositories: readonly {
    readonly repository: SoftwareRepositoryName;
    readonly branch: string;
    readonly pullRequestUrl?: string;
  }[];
}

/** The last task-linked PR per repository owns its branch; old reservations retain their target. */
export function softwareTarget(request: {
  readonly task: Pick<
    LaunchRequest["task"],
    "id" | "title" | "pullRequests" | "taskTypes" | "externalId"
  >;
  readonly softwareBranch?: string;
}): SoftwareTarget {
  if (request.softwareBranch?.startsWith("factory/")) {
    return { branch: request.softwareBranch, repositories: [] };
  }

  const title = request.task.title
    .replace(/^\s*\[?ECM-[1-9]\d*\]?[\s:-]*/iu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .split("-")
    .slice(0, 4)
    .join("-")
    .slice(0, 32)
    .replace(/-$/u, "");

  const prefix = /^\s*refactor\b/iu.test(request.task.title)
    ? "refactor"
    : request.task.taskTypes.includes("Bug") || /^\s*(fix|repair)\b/iu.test(request.task.title)
      ? "fix"
      : "feat";

  // The ticket ID keeps generated branches unique, so a branch identifies its task.
  const ticket = request.task.externalId
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");

  const name = ticket
    ? [ticket, title].filter(Boolean).join("-")
    : `${title || "task"}-${request.task.id
        .replace(/[^a-z0-9]/giu, "")
        .slice(0, 8)
        .toLowerCase()}`;

  const branch = request.softwareBranch ?? `${prefix}/${name}`;

  const repositories = SOFTWARE_REPOSITORIES.flatMap((repository) => {
    const references = request.task.pullRequests.filter((pr) => pr.repository === repository);
    const originals = references.filter((pr) => !pr.published);
    const candidates = originals.length ? originals : references;

    const pr = candidates.at(-1);

    return pr ? [{ repository, branch: pr.branch, pullRequestUrl: pr.url }] : [];
  });

  return { branch, taskId: request.task.id, repositories };
}

export function softwareRepositoryTarget(
  target: SoftwareTarget,
  repository: SoftwareRepositoryName,
) {
  return (
    target.repositories.find((candidate) => candidate.repository === repository) ?? {
      repository,
      branch: target.branch,
      pullRequestUrl: undefined,
    }
  );
}

export function softwareTargetPrompt(target: SoftwareTarget): string[] {
  return [
    `For repositories without a linked PR, use the branch ${target.branch} exactly as given.`,
    ...target.repositories.map(
      (pr) =>
        `Reuse ${pr.repository} branch ${pr.branch} from ${pr.pullRequestUrl}. If deleted, fetch its refs/pull/<number>/head and restore the same branch name before applying changes.`,
    ),
    "Original linked PR branches remain the target even after merge or closure. Reuse an open PR on that branch; if it was merged or closed, open the follow-up PR from the same restored branch. Do not create a replacement branch.",
    "Preserve human commits. Do not force-push, rebase, overwrite history, or use an ours merge to discard remote work.",
    "Hand off the published PR URL, changes, and validation to the original PR author or task owner for review.",
    "Do not invent reviewer identity or claim notification delivery. If no configured review-notification contract is available, explicitly state that review handoff is required; use only the established review status through the factory's existing delivery contract.",
  ];
}
