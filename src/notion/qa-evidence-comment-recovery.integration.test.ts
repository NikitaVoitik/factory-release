import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { NotionApiTaskSource } from "./notion-task-source.ts";
import { NotionQaEvidenceDelivery } from "./qa-evidence-delivery.ts";

// Notion echoes each span's visible text and link target.
const COMMENT_POST = v.object({
  parent: v.object({ page_id: v.string() }),
  rich_text: v.array(
    v.object({
      text: v.object({ content: v.string(), link: v.optional(v.object({ url: v.string() })) }),
    }),
  ),
});

const span = (plain_text: string, url?: string) => ({
  plain_text,
  text: { link: url ? { url } : null },
});

const echoed = (body: v.InferOutput<typeof COMMENT_POST>) =>
  body.rich_text.map((part) => ({
    plain_text: part.text.content,
    text: { link: part.text.link ?? null },
  }));

// Links frozen before evidence moved to Factory pages keep their original comment bytes:
// a Markdown plaintext claim, or the S3 HTML viewer's rich text with sibling downloads.
test.each([
  ["delivered", "markdown"],
  ["ambiguous", "markdown"],
  ["delivered", "s3-viewer"],
  ["ambiguous", "s3-viewer"],
] as const)(
  "frozen legacy %s %s comments still corroborate the original comment without reposting",
  async (state, format) => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    let posts = 0;
    let reads = 0;
    let original: Array<{ plain_text: string; text: { link: { url: string } | null } }> = [];

    const source = new NotionApiTaskSource("synthetic-token", async (_url, init) => {
      if (init?.method === "POST") {
        posts += 1;
        throw new Error("Historical evidence must not be posted again");
      }

      reads += 1;

      return Response.json({
        results: [{ id: "historical-comment", rich_text: original }],
        has_more: false,
        next_cursor: null,
      });
    });

    try {
      const accepted = store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "legacy-page",
          externalId: "ECM-18",
          title: "Historical comment",
          description: "Synthetic",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        "2026-10-01T10:00:00Z",
      );

      if (accepted.outcome !== "accepted") {
        throw new Error("Expected accepted task");
      }

      const snapshot = store.reserveNextWorkOrder(
        "legacy-attempt",
        digestAttemptCredential("synthetic-worker"),
      );

      if (!snapshot) {
        throw new Error("Expected QA work order");
      }

      const prefix = `qa/${snapshot.task.id}/${snapshot.attemptId}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/`;
      expect(
        store.finishQaAttempt(snapshot.task.id, snapshot.attemptId, {
          outcome: "blocked",
          summary: "Synthetic",
          blockingReason: "Synthetic",
          repositories: [],
          checks: [],
          evidencePackage: {
            status: "complete",
            warnings: [],
            manifestRef: {
              bucket: "synthetic-evidence",
              key: `${prefix}manifest.json`,
              sha256: "a".repeat(64),
              reportFile: "report.html",
            },
          },
        }).accepted,
      ).toBe(true);
      const frozenUrl = `https://evidence.example/${prefix}${format === "markdown" ? "report.md" : "report.html"}`;
      store.ensureQaEvidenceComment(snapshot.task.id, snapshot.attemptId, "legacy-page", frozenUrl);
      expect(store.claimQaEvidenceCommentPost(snapshot.attemptId)).not.toBeNull();

      if (state === "delivered") {
        store.markQaEvidenceCommentDelivered(snapshot.attemptId);
      }

      const marker = createHash("sha256")
        .update(JSON.stringify([snapshot.task.id, snapshot.attemptId]))
        .digest("hex");

      const sibling = (name: string) => `https://evidence.example/${prefix}${name}`;

      original =
        format === "markdown"
          ? [
              span(
                `QA evidence (human-readable report)\n${frozenUrl}\nFactory task: ${snapshot.task.id}\nQA attempt: ${snapshot.attemptId}\n[factory-qa-evidence:${marker}]`,
              ),
            ]
          : [
              span("QA: Blocked"),
              span("\n0 passed · 0 failed · 0 blocked\n"),
              span("View QA report", frozenUrl),
              span(" · "),
              span("Markdown", sibling("report.md")),
              span(" · "),
              span("JSON", sibling("report.json")),
              span(" · "),
              span("Artifact manifest", sibling("manifest.json")),
            ];
      const errors: Error[] = [];

      const delivery = new NotionQaEvidenceDelivery(
        store,
        source,
        { bucket: "synthetic-evidence", origin: "https://factory.example" },
        (error) => errors.push(error),
      );

      await delivery.sync();
      await delivery.sync();
      expect(posts).toBe(0);
      expect(reads).toBe(state === "delivered" ? 0 : 1);
      expect(errors).toEqual([]);
      expect(store.getQaEvidenceComment(snapshot.task.id, snapshot.attemptId)).toMatchObject({
        url: frozenUrl,
      });
      expect(
        store.getQaEvidenceComment(snapshot.task.id, snapshot.attemptId)?.deliveredAt,
      ).not.toBeNull();
    } finally {
      database.$client.close();
    }
  },
);

// Separate regression owner for transport liveness: the existing primary proof
// covers lost-response corroboration, but cannot catch definitely rejected writes
// becoming permanently uncertain. No new production injection seams are needed.
test.each([
  "local-throttle",
  "http-429",
  "http-403",
  "network-loss",
  "http-500",
  "http-408",
  "invalid-success",
] as const)(
  "comment delivery distinguishes safe recovery from uncertainty: %s",
  async (scenario) => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const errors: Error[] = [];
    const comments: Array<{ id: string; rich_text: ReturnType<typeof echoed> }> = [];
    let now = 1_000;
    let recovered = false;
    let postRequests = 0;
    let throttleRequests = 0;

    const source = new NotionApiTaskSource(
      "synthetic-token",
      async (_url, init) => {
        if (init?.method === "PATCH") {
          throttleRequests += 1;

          return new Response("synthetic-private-body", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }

        if (init?.method !== "POST") {
          if (scenario === "local-throttle" && !recovered && throttleRequests === 0) {
            // A concurrent status request establishes a shared throttle after the
            // comment read started but before delivery can send its comment POST.
            // eslint-disable-next-line vitest/no-conditional-expect -- only this scenario injects the concurrent throttle and must establish its actual rejection
            await expect(source.updateStatus("synthetic-page", "QA Passed")).rejects.toThrow(
              "Notion returned 429",
            );
          }

          return Response.json({ results: comments, has_more: false, next_cursor: null });
        }

        postRequests += 1;
        const body = v.parse(COMMENT_POST, JSON.parse(v.parse(v.string(), init.body)));

        const comment = {
          id: "synthetic-comment",
          rich_text: echoed(body),
        };

        if (!recovered) {
          switch (scenario) {
            case "http-429":
              return new Response("synthetic-private-body", {
                status: 429,
                headers: { "retry-after": "1" },
              });
            case "http-403":
              return new Response("synthetic-private-body", { status: 403 });
            case "network-loss":
              throw new Error("synthetic-private-network-details");
            case "http-500":
              return new Response("synthetic-private-body", { status: 500 });
            case "http-408":
              return new Response("synthetic-private-body", { status: 408 });
            case "invalid-success":
              return Response.json({ id: "synthetic-comment", rich_text: [] });
            case "local-throttle":
              throw new Error("The locally throttled POST must never reach fetch");
          }
        }

        comments.push(comment);

        return Response.json(comment);
      },
      undefined,
      undefined,
      () => now,
    );

    try {
      const accepted = store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "synthetic-page",
          externalId: "ECM-17",
          title: "Synthetic rejection recovery",
          description: "Synthetic transport-only evidence",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        "2026-10-01T10:00:00Z",
      );

      if (accepted.outcome !== "accepted") {
        throw new Error("Expected accepted task");
      }

      const snapshot = store.reserveNextWorkOrder(
        "qa-recovery",
        digestAttemptCredential("synthetic-worker"),
      );

      if (!snapshot) {
        throw new Error("Expected QA work order");
      }

      expect(
        store.finishQaAttempt(snapshot.task.id, snapshot.attemptId, {
          outcome: "blocked",
          summary: "Synthetic blocked result",
          blockingReason: "Synthetic boundary",
          checks: [],
          repositories: [],
          evidencePackage: {
            status: "complete",
            warnings: [],
            manifestRef: {
              bucket: "synthetic-evidence",
              key: `qa/${snapshot.task.id}/${snapshot.attemptId}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/manifest.json`,
              sha256: "a".repeat(64),
            },
          },
        }).accepted,
      ).toBe(true);

      const delivery = () =>
        new NotionQaEvidenceDelivery(
          store,
          source,
          { bucket: "synthetic-evidence", origin: "https://evidence.example" },
          (error) => errors.push(error),
        );

      await delivery().sync();
      expect(postRequests).toBe(scenario === "local-throttle" ? 0 : 1);
      expect(
        store.getQaEvidenceComment(snapshot.task.id, snapshot.attemptId)?.deliveredAt,
      ).toBeNull();
      recovered = true;
      now += 1_001; // Controlled clock advancement, not a sleep or retry loop.

      // Two coordinators compete after recovery; only one may own a new POST.
      await Promise.all([delivery().sync(), delivery().sync()]);
      const definitelyRejected = ["local-throttle", "http-429", "http-403"].includes(scenario);

      expect(comments).toHaveLength(definitelyRejected ? 1 : 0);
      expect(postRequests).toBe(definitelyRejected && scenario !== "local-throttle" ? 2 : 1);
      expect(
        Boolean(store.getQaEvidenceComment(snapshot.task.id, snapshot.attemptId)?.deliveredAt),
      ).toBe(definitelyRejected);
      expect(errors.map((error) => error.message).join("\n")).not.toContain("synthetic-private");

      const receiptDirectory = join(process.cwd(), "test-results", "notion-qa-evidence");
      await mkdir(receiptDirectory, { recursive: true });
      await writeFile(
        join(receiptDirectory, `recovery-${scenario}.json`),
        JSON.stringify(
          { scenario, definitelyRejected, postRequests, acknowledgedComments: comments.length },
          null,
          2,
        ),
      );
    } finally {
      database.$client.close();
    }
  },
);
