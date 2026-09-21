import * as v from "valibot";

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
    pullRequestBranch: v.optional(REQUIRED_TEXT),
    pullRequestUrl: v.optional(v.pipe(REQUIRED_TEXT, v.url())),
  }),
  v.check(
    (input) => input.source !== "notion" || input.sourceId !== undefined,
    "Notion tasks require a sourceId",
  ),
);

export type TaskInput = v.InferOutput<typeof TASK_INPUT_SCHEMA>;

export type TaskSource = (typeof TASK_SOURCES)[number];

export type TaskSide = (typeof TASK_SIDES)[number];

export type TaskType = (typeof TASK_TYPES)[number];
