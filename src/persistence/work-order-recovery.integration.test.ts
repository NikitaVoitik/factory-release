import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digestAttemptCredential } from "../attempt-credential.ts";
import type { QaReport } from "../worker/qa-report.ts";
import { openFactoryDatabase } from "./database.ts";
import { TaskStore } from "./task-store.ts";

// These checks use independent connections to a real SQLite file. The process
// E2E owns delivery; this suite owns reservation and recovery across reopen.
describe("work-order persistence across coordinator connections", () => {
  it("reserves once and prevents a later task edit or snapshot overwrite from changing the work order", async () => {
    await withStores(async (primary, secondary, databasePath) => {
      primary.createTask("task-a", {
        source: "cli",
        title: "Original title",
        description: "Original instructions",
        complexity: "S",
        taskTypes: [],
      });

      const reserved = primary.reserveNextWorkOrder(
        "attempt-a",
        digestAttemptCredential("token-a"),
      );

      expect(reserved?.task.description).toBe("Original instructions");
      expect(
        secondary.reserveNextWorkOrder("attempt-b", digestAttemptCredential("token-b")),
      ).toBeNull();

      const reopened = openFactoryDatabase(databasePath);

      try {
        reopened.$client
          .prepare("UPDATE tasks SET title = ?, description = ? WHERE id = ?")
          .run("Edited title", "Edited instructions", "task-a");
        const recovered = new TaskStore(reopened);

        expect(recovered.getWorkOrder("attempt-a", "token-a")).toMatchObject({
          task: { title: "Original title", description: "Original instructions" },
        });
        expect(recovered.getWorkOrder("attempt-a", "token-b")).toBeNull();
        expect(() =>
          reopened.$client
            .prepare("UPDATE work_orders SET snapshot_json = ? WHERE attempt_id = ?")
            .run('{"task":"changed"}', "attempt-a"),
        ).toThrow("work order snapshots cannot be updated");

        // Another connection may already have authenticated when an operator
        // quarantines an uncertain worker; the store must fence its late writes.
        expect(recovered.quarantineWorkOrder("attempt-a")).toBe(true);
        expect(
          primary.recordSoftwarePublication("task-a", "attempt-a", {
            repository: "client",
            branch: "synthetic",
            url: "https://github.com/example-org/client/pull/10",
          }),
        ).toBe(false);
        expect(
          primary.finishSoftwareAttempt("task-a", "attempt-a", { outcome: "failed" }),
        ).toMatchObject({
          accepted: false,
          reason: "attempt_quarantined",
        });
        expect(primary.getWorkOrderStatus("attempt-a")?.status).toBe("quarantined");
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("retains QA quarantine across restart and fences a late result without undoing accepted software", async () => {
    await withStores(async (primary, secondary, databasePath) => {
      const input = {
        source: "notion" as const,
        sourceId: "page-qa",
        title: "Independent QA",
        description: "Synthetic task",
        complexity: "S" as const,
        taskTypes: [],
      };

      primary.createTask("task-qa", input);
      expect(
        primary.reserveNextWorkOrder("software-attempt", digestAttemptCredential("software-token"))
          ?.claim.workType,
      ).toBe("software");
      expect(
        primary.finishSoftwareAttempt("task-qa", "software-attempt", {
          outcome: "prepped",
          publications: [
            {
              repository: "client",
              branch: "synthetic",
              url: "https://github.com/example-org/client/pull/9",
            },
          ],
        }).accepted,
      ).toBe(true);
      expect(primary.getWorkOrder("software-attempt", "software-token")).toBeNull();
      expect(primary.acceptNotionTrigger(input, "Prepped", "2026-01-01T00:00:00Z").outcome).toBe(
        "accepted",
      );
      expect(
        secondary.reserveNextWorkOrder("qa-attempt", digestAttemptCredential("qa-token"))?.claim
          .workType,
      ).toBe("qa");
      expect(secondary.quarantineWorkOrder("qa-attempt")).toBe(true);

      const reopened = openFactoryDatabase(databasePath);

      try {
        const recovered = new TaskStore(reopened);

        const lateReport: QaReport = {
          outcome: "blocked",
          summary: "Synthetic late QA report",
          blockingReason: "Worker stopped before confirmation",
          checks: [],
          repositories: [],
          evidencePackage: { status: "unavailable", warnings: [] },
        };

        expect(recovered.getWorkOrder("qa-attempt", "qa-token")).toBeNull();
        expect(recovered.authenticateAttempt("task-qa", "qa-attempt", "qa", "qa-token")).toBe(
          false,
        );
        expect(recovered.finishQaAttempt("task-qa", "qa-attempt", lateReport)).toMatchObject({
          accepted: false,
          reason: "attempt_quarantined",
        });
        expect(recovered.getWorkOrderStatus("qa-attempt")?.status).toBe("quarantined");
        expect(recovered.quarantineWorkOrder("software-attempt")).toBe(false);
        expect(recovered.getWorkOrderStatus("software-attempt")?.status).toBe("completed");
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("pins failed QA feedback for the next software attempt despite a later report edit", async () => {
    await withStores(async (primary, secondary, databasePath) => {
      const input = {
        source: "notion" as const,
        sourceId: "page-retry",
        title: "Retry after QA",
        description: "Synthetic retry",
        complexity: "S" as const,
        taskTypes: [],
      };

      primary.createTask("retry-task", input);
      expect(
        primary.reserveNextWorkOrder("first-software", digestAttemptCredential("first-token"))
          ?.claim.workType,
      ).toBe("software");
      expect(
        primary.finishSoftwareAttempt("retry-task", "first-software", {
          outcome: "prepped",
          publications: [
            {
              repository: "client",
              branch: "retry-synthetic",
              url: "https://github.com/example-org/client/pull/11",
            },
          ],
        }).accepted,
      ).toBe(true);
      expect(primary.acceptNotionTrigger(input, "Prepped", "2026-01-01T00:00:00Z").outcome).toBe(
        "accepted",
      );
      expect(
        secondary.reserveNextWorkOrder("qa-failure", digestAttemptCredential("qa-token"))?.claim
          .workType,
      ).toBe("qa");

      const failedReport: QaReport = {
        outcome: "failed",
        summary: "Synthetic QA failure",
        blockingReason: null,
        checks: [
          {
            checkId: "broken",
            name: "Behavioral check",
            status: "failed",
            expected: "Works",
            observed: "Broken",
            evidence: [],
            startedAt: "2026-01-01T00:00:00Z",
            completedAt: "2026-01-01T00:00:01Z",
          },
        ],
        repositories: [],
        evidencePackage: { status: "unavailable", warnings: [] },
      };

      expect(secondary.finishQaAttempt("retry-task", "qa-failure", failedReport).accepted).toBe(
        true,
      );

      const retry = primary.reserveNextWorkOrder(
        "second-software",
        digestAttemptCredential("second-token"),
      );

      expect(retry?.claim.workType).toBe("software");
      expect(retry?.qaReport).toEqual(failedReport);

      const reopened = openFactoryDatabase(databasePath);

      try {
        reopened.$client
          .prepare("UPDATE qa_reports SET report_json = ? WHERE attempt_id = ?")
          .run(
            JSON.stringify({ ...failedReport, summary: "Changed after reservation" }),
            "qa-failure",
          );
        expect(
          new TaskStore(reopened).getWorkOrder("second-software", "second-token")?.qaReport,
        ).toEqual(failedReport);
      } finally {
        reopened.$client.close();
      }
    });
  });

  it("preserves legacy local attempts without a work-order row and rejects unknown locators", async () => {
    await withStores(async (primary, secondary) => {
      primary.createTask("local-task", {
        source: "cli",
        title: "Existing local worker",
        description: "No remote transport",
        complexity: "S",
        taskTypes: [],
      });
      const claim = primary.claimNext();

      if (!claim) {
        throw new Error("Local task was not queued");
      }

      expect(
        primary.startClaim(
          claim.id,
          claim.claimId,
          "local-attempt",
          claim.taskVersion,
          digestAttemptCredential("local-token"),
        ).accepted,
      ).toBe(true);
      expect(secondary.getWorkOrderStatus("local-attempt")).toBeNull();
      expect(
        secondary.authenticateAttempt("local-task", "local-attempt", "software", "local-token"),
      ).toBe(true);
      expect(secondary.getWorkOrder("local-attempt", "local-token")).toBeNull();
      expect(secondary.getWorkOrder("unknown-attempt", "local-token")).toBeNull();
      expect(secondary.getWorkOrderStatus("unknown-attempt")).toBeNull();
    });
  });

  it("rolls back a colliding attempt ID without consuming the next task", async () => {
    await withStores(async (primary, secondary) => {
      primary.createTask("first-task", {
        source: "cli",
        title: "First",
        description: "First work order",
        complexity: "S",
        taskTypes: [],
      });
      expect(
        primary.reserveNextWorkOrder("repeated-attempt", digestAttemptCredential("first-token"))
          ?.task.id,
      ).toBe("first-task");
      secondary.createTask("second-task", {
        source: "cli",
        title: "Second",
        description: "Second work order",
        complexity: "S",
        taskTypes: [],
      });

      expect(() =>
        secondary.reserveNextWorkOrder("repeated-attempt", digestAttemptCredential("other-token")),
      ).toThrow("UNIQUE constraint failed");
      expect(secondary.getTask("second-task")).toMatchObject({
        state: "software_queued",
        activeAttempt: null,
      });
      expect(primary.getWorkOrder("repeated-attempt", "first-token")?.task.id).toBe("first-task");
      expect(
        secondary.reserveNextWorkOrder("new-attempt", digestAttemptCredential("other-token"))?.task
          .id,
      ).toBe("second-task");
    });
  });
});

async function withStores(
  run: (primary: TaskStore, secondary: TaskStore, databasePath: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "factory-work-order-recovery-"));
  const databasePath = join(root, "factory.sqlite");
  let primary: ReturnType<typeof openFactoryDatabase> | undefined;
  let secondary: ReturnType<typeof openFactoryDatabase> | undefined;

  try {
    primary = openFactoryDatabase(databasePath);
    secondary = openFactoryDatabase(databasePath);
    await run(new TaskStore(primary), new TaskStore(secondary), databasePath);
  } finally {
    try {
      secondary?.$client.close();
      primary?.$client.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}
