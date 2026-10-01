import { expect, test } from "vitest";
import { resolveQaEvidenceLink } from "./qa-evidence-link.ts";
import type { QaReportRecord } from "../persistence/task-store.ts";

test.each(["wrong-bucket", "wrong-attempt", "local", "no-config"] as const)(
  "public report links reject %s rather than exposing another report",
  (scenario) => {
    const candidate: QaReportRecord = {
      taskId: "task",
      attemptId: "attempt",
      createdAt: "2026-01-01T00:00:00Z",
      report: {
        outcome: "blocked",
        summary: "Blocked",
        blockingReason: "Unavailable",
        checks: [],
        repositories: [],
        evidencePackage:
          scenario === "local"
            ? {
                status: "complete",
                warnings: [],
                directory: "/private/local-evidence",
                report: "report.json",
                manifest: "manifest.json",
              }
            : {
                status: "complete",
                warnings: [],
                manifestRef: {
                  bucket: scenario === "wrong-bucket" ? "other-bucket" : "evidence-bucket",
                  key: `qa/task/${scenario === "wrong-attempt" ? "older" : "attempt"}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/manifest.json`,
                  sha256: "a".repeat(64),
                },
              },
      },
    };

    expect(
      resolveQaEvidenceLink(
        candidate,
        scenario === "no-config"
          ? undefined
          : {
              bucket: "evidence-bucket",
              origin: "https://evidence.example",
            },
      ),
    ).toBeNull();
  },
);
