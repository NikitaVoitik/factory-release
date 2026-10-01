import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { taskBranch } from "./git-repository.ts";

export interface SoftwareTarget {
  readonly branch: string;
}

/** Task identity selects publication; historical PRs are context, not deliverables. */
export function softwareTarget(request: Pick<LaunchRequest, "task">): SoftwareTarget {
  const { task } = request;

  const title = task.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 60)
    .replace(/-$/u, "");

  return { branch: taskBranch(`${title || "task"}-${task.id}`) };
}

export function softwareTargetPrompt(target: SoftwareTarget): string[] {
  return [
    `Use the readable, stable task branch ${target.branch} for software publication, including QA fixes.`,
    "Historical task PRs are context, not mandatory deliverables. Reuse an open PR on the task branch or create a fix PR when prior work was merged or closed.",
    "Preserve human commits. Do not force-push, rebase, overwrite history, or use an ours merge to discard remote work.",
    "Hand off the published PR URL, changes, and validation to the original PR author or task owner for review.",
    "Do not invent reviewer identity or claim notification delivery. If no configured review-notification contract is available, explicitly state that review handoff is required; use only the established review status through the factory's existing delivery contract.",
  ];
}
