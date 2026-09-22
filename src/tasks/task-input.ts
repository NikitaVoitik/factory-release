import * as v from "valibot";
import { SOFTWARE_REPOSITORIES } from "./repositories.ts";

export const TASK_SOURCES = ["notion", "cli"] as const;

export const TASK_SIDES = ["Parser", "Back", "Front", "Product", "Design"] as const;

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

export const TASK_INPUT_SCHEMA = v.pipe(
  v.strictObject({
    source: v.optional(v.picklist(TASK_SOURCES), "cli"),
    sourceId: v.optional(v.pipe(v.string(), v.nonEmpty())),
    title: REQUIRED_TEXT,
    summary: v.optional(v.string()),
    description: REQUIRED_TEXT,
    complexity: v.picklist(TASK_COMPLEXITIES),
    side: v.optional(v.picklist(TASK_SIDES)),
    taskTypes: v.optional(v.array(v.picklist(TASK_TYPES)), []),
    pullRequests: v.optional(
      v.array(
        v.object({
          repository: v.picklist(SOFTWARE_REPOSITORIES),
          branch: REQUIRED_TEXT,
          url: v.pipe(REQUIRED_TEXT, v.url()),
        }),
      ),
      [],
    ),
  }),
  v.check(
    (input) => input.source !== "notion" || input.sourceId !== undefined,
    "Notion tasks require a sourceId",
  ),
);

type ParsedTaskInput = v.InferOutput<typeof TASK_INPUT_SCHEMA>;

export type TaskInput = Omit<ParsedTaskInput, "pullRequests"> & {
  readonly pullRequests?: ParsedTaskInput["pullRequests"];
};

export type TaskSource = (typeof TASK_SOURCES)[number];

export type TaskSide = (typeof TASK_SIDES)[number];

export type TaskType = (typeof TASK_TYPES)[number];

export type PullRequestReference = ParsedTaskInput["pullRequests"][number];
