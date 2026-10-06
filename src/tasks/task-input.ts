import * as v from "valibot";
import { SOFTWARE_REPOSITORIES, pullRequestUrlMatchesRepository } from "./repositories.ts";

export const TASK_SOURCES = ["notion", "cli", "agent", "slack"] as const;

export const TASK_TYPES = [
  "Bug",
  "Research",
  "Feature",
  "Improvement",
  "Idea",
  "Design System",
] as const;

export const TASK_COMPLEXITIES = ["XS", "S", "S+", "M", "L", "XL"] as const;

const REQUIRED_TEXT = v.pipe(v.string(), v.regex(/\S/u, "Must contain non-whitespace text"));

export const PULL_REQUEST_REFERENCE_SCHEMA = v.pipe(
  v.object({
    repository: v.picklist(SOFTWARE_REPOSITORIES),
    branch: REQUIRED_TEXT,
    url: v.pipe(REQUIRED_TEXT, v.url()),
  }),
  v.check(
    (pullRequest) => pullRequestUrlMatchesRepository(pullRequest.repository, pullRequest.url),
    "Pull request URL must match its product repository",
  ),
);

export const TASK_INPUT_SCHEMA = v.pipe(
  v.strictObject({
    source: v.optional(v.picklist(TASK_SOURCES), "cli"),
    sourceId: v.optional(v.pipe(v.string(), v.nonEmpty())),
    externalId: v.optional(v.pipe(v.string(), v.regex(/^ECM-[1-9]\d*$/u))),
    title: REQUIRED_TEXT,
    summary: v.optional(v.string()),
    description: REQUIRED_TEXT,
    complexity: v.picklist(TASK_COMPLEXITIES),
    taskTypes: v.optional(v.array(v.picklist(TASK_TYPES)), []),
    pullRequests: v.optional(v.array(PULL_REQUEST_REFERENCE_SCHEMA), []),
    manualQa: v.optional(v.boolean()),
  }),
  v.check(
    (input) => input.source !== "notion" || input.sourceId !== undefined,
    "Notion tasks require a sourceId",
  ),
  v.check(
    (input) => input.source !== "notion" || input.externalId !== undefined,
    "Notion tasks require an externalId",
  ),
);

type ParsedTaskInput = v.InferOutput<typeof TASK_INPUT_SCHEMA>;

export type TaskInput = Omit<ParsedTaskInput, "pullRequests"> & {
  readonly pullRequests?: ParsedTaskInput["pullRequests"];
};

export type TaskSource = (typeof TASK_SOURCES)[number];

/** Conversational QA intake never authorizes software implementation. */
export function isQaOnlyTaskSource(source: TaskSource): boolean {
  return source === "agent" || source === "slack";
}

export type TaskType = (typeof TASK_TYPES)[number];

export type PullRequestReference = ParsedTaskInput["pullRequests"][number];
