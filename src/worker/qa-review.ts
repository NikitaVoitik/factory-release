/**
 * An independent review of a QA run's blocked checks. A fresh, read-only Codex
 * session with no browser or Factory tools reads the task, the plan, the check
 * journal and the code, and for each blocked check either accepts it or
 * challenges it with a concrete route QA has not tried. QA then gets one turn
 * to try the challenged routes before it decides the outcome.
 */
import { join } from "node:path";
import * as v from "valibot";
import type { QaAgentInput } from "../dispatcher/local-qa-process-launcher.ts";
import { QA_CHECK_JOURNAL_FILENAME, type QaCheck } from "./qa-report.ts";

export const QA_REVIEW_FILENAME = "diagnostics/qa-review.json";

/** The reviewer runs on a different model from QA, so it does not share QA's blind spots. */
export const QA_REVIEW_MODEL = { model: "gpt-6.1-sol", reasoningEffort: "high" } as const;

export const QA_REVIEW_SCHEMA_FILENAME = "internal/qa-review-schema.json";

const REVIEW_TEXT = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000));

const QA_REVIEW_SCHEMA = v.strictObject({
  reviews: v.array(
    v.strictObject({
      checkId: v.pipe(v.string(), v.regex(/^[1-9]\d{0,5}$/u)),
      decision: v.picklist(["accept", "challenge"]),
      coversMainChange: v.boolean(),
      reason: REVIEW_TEXT,
      route: v.nullable(REVIEW_TEXT),
    }),
  ),
});

export type QaReview = v.InferOutput<typeof QA_REVIEW_SCHEMA>;

/** Codex --output-schema for the reviewer's reply; mirrors QA_REVIEW_SCHEMA. */
export const QA_REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reviews"],
  properties: {
    reviews: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["checkId", "decision", "coversMainChange", "reason", "route"],
        properties: {
          checkId: { type: "string", description: "Number of the blocked check." },
          decision: { type: "string", enum: ["accept", "challenge"] },
          coversMainChange: {
            type: "boolean",
            description: "Whether the check covers a behaviour the task's main change is about.",
          },
          reason: { type: "string", description: "Why you accept or challenge it." },
          route: {
            type: ["string", "null"],
            description: "For a challenge: the concrete route QA should try. Null when accepted.",
          },
        },
      },
    },
  },
} as const;

/**
 * Keeps only reviews of checks that are still blocked, at most one per check.
 * Returns null when the reply is not a valid review.
 */
export function parseQaReview(output: string | null, blocked: readonly QaCheck[]): QaReview | null {
  try {
    const decoded = v.safeParse(QA_REVIEW_SCHEMA, JSON.parse(output ?? ""));

    if (!decoded.success) {
      return null;
    }

    const ids = new Set(blocked.map((check) => check.checkId));
    const seen = new Set<string>();

    return {
      reviews: decoded.output.reviews.filter((review) => {
        if (!ids.has(review.checkId) || seen.has(review.checkId)) {
          return false;
        }

        seen.add(review.checkId);

        return true;
      }),
    };
  } catch {
    return null;
  }
}

/** The review asks QA for another turn only when it challenges a check with a route. */
export function qaReviewChallenges(review: QaReview): QaReview["reviews"] {
  return review.reviews.filter((item) => item.decision === "challenge" && item.route !== null);
}

export function createQaReviewPrompt(
  input: QaAgentInput,
  blocked: readonly QaCheck[],
  repositories: string,
): string {
  const { task } = input.request;

  return [
    "You are reviewing a QA run before its result is accepted. QA has finished; some of its checks are blocked, meaning QA said it could not test them. Your job is to catch checks QA gave up on too early.",
    "",
    "You cannot run checks, open a browser or call the app: you only read. Read the task, QA's coverage plan, the check journal and the code under test, then judge each blocked check:",
    "- challenge: a realistic route QA has not tried could test it. Name one concrete route QA can follow in the same environment (staging, its browser tools, its API tool and its shell), specific to this code.",
    "- accept: every realistic route was tried or cannot work, or testing it would need something QA cannot have (a production-only secret, physical hardware, changing shared staging).",
    "",
    "Routes QA often misses:",
    "- Reuse the app's own traffic: capture a real request or WebSocket frame the app sends in one browser session and replay it from another session or account, instead of building the payload from scratch.",
    "- Use two browser sessions or accounts at once to test what one user does to another (permissions, sync, read-only access).",
    "- Wait out a documented timeout or expiry of up to 45 minutes; QA runs may take hours.",
    "- Force a state with Playwright request routing (delay, fail or replace a response), going offline, or throttling, when the product's own reaction is what is being tested.",
    "- Find a supported way in the code: a config value, a test hook or an API that reaches the state.",
    "Do not challenge a check by asking QA to forge the result, read secrets, or change staging services.",
    "",
    "For every blocked check, also say whether it covers a behaviour the task's main change is about (coversMainChange). QA decides the outcome after your review; a blocked check that covers the main change usually means the run should not pass.",
    "",
    `Task ID: ${task.externalId ?? task.id}`,
    `Title: ${task.title}`,
    `Pull requests: ${task.pullRequests.map((pullRequest) => `${pullRequest.repository}: ${pullRequest.url}`).join(", ") || "none"}`,
    `Repositories: ${repositories}`,
    `QA coverage plan: ${join(input.artifactDirectory, "diagnostics", "qa-plan.md")}`,
    `Check journal (every recorded check, with retries): ${join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME)}`,
    `Artifact directory: ${input.artifactDirectory}`,
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    "",
    "Blocked checks:",
    ...blocked.map((check) =>
      [
        `<check id="${check.checkId}">`,
        `Name: ${check.name}`,
        `Expected: ${check.expected}`,
        `Observed: ${check.observed}`,
        "</check>",
      ].join("\n"),
    ),
    "",
    "Reply with one review per blocked check, in the required JSON format.",
  ].join("\n");
}

export function createQaFollowUpPrompt(review: QaReview, blocked: readonly QaCheck[]): string {
  const names = new Map(blocked.map((check) => [check.checkId, check.name]));

  const describe = (item: QaReview["reviews"][number]) =>
    [
      `- Check ${item.checkId} (${names.get(item.checkId) ?? "unknown"}): ${item.decision}${item.coversMainChange ? ", covers the main change" : ""}.`,
      `  Reason: ${item.reason}`,
      ...(item.route ? [`  Route to try: ${item.route}`] : []),
    ].join("\n");

  return [
    "An independent reviewer read your blocked checks, the plan and the code.",
    "",
    ...review.reviews.map(describe),
    "",
    "For each challenged check, try the route (or a better one you now see). Record the result with qa_checks.record_check and retryOf set to the check's number, whether it passes, fails or is still blocked; when still blocked, say what happened on the route. You may record new checks too.",
    "",
    "Then decide the outcome and reply with exactly one JSON object, no Markdown:",
    '{"outcome":"passed|blocked","summary":"What was verified, what failed and what could not be tested.","blockingReason":"What remains unverified, or null"}',
    "Any failed check fails the run whatever you reply. Reply blocked when a check that covers the main change is still blocked.",
  ].join("\n");
}
