import { expect, test } from "@playwright/test";
import { withOfflineWarmQa } from "./fixtures/offline-warm-qa.ts";

test("two serialized QA sessions reuse one warm worker then stop only after verified idle cleanup", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("success", testInfo, async (worker) => {
    const first = await worker.start();
    const firstLease = worker.lease();
    const firstSlot = worker.slot();
    expect(firstLease?.status).toBe("completed");
    expect(firstSlot?.state).toBe("idle");
    const checkpoint = worker.conversation(first.conversationId);
    expect(checkpoint?.version).toBe(1);

    const second = await worker.continue(first.conversationId);
    const secondLease = worker.lease();
    expect(second).toEqual(first);
    expect(secondLease?.id).not.toBe(firstLease?.id);
    expect(secondLease?.generation).toBe((firstLease?.generation ?? 0) + 1);
    expect(secondLease?.expectedThreadId).toBe(checkpoint?.threadId);
    expect(secondLease?.expectedVersion).toBe(1);
    expect(secondLease?.status).toBe("completed");
    expect(worker.conversation(first.conversationId)?.version).toBe(2);
    expect(worker.slot()?.state).toBe("idle");
    expect(worker.slot()?.bootId).toBe(firstSlot?.bootId);
    expect(worker.slot()?.instanceId).toBe(firstSlot?.instanceId);
    expect(await worker.nativeTurns()).toBe(2);
    expect(worker.receipt.starts).toBe(1);
    expect(worker.receipt.clears).toBe(2);
    expect(worker.receipt.checkpointWrites).toBe(2);
    // Both completions verify the uploaded bytes; continuation preflight also
    // verifies the saved checkpoint before reserving its next version.
    expect(worker.receipt.checkpointReads).toBe(3);
    expect(worker.receipt.actions).toEqual(
      [1, 2].flatMap(() => [
        { action: "boot", status: 204 },
        { action: "work", status: 200 },
        { action: "complete", status: 204 },
        { action: "cleanup", status: 204 },
      ]),
    );
    expect(worker.receipt.stops).toBe(0);

    await worker.stopIdle();
    expect(worker.receipt.stops).toBe(1);
    expect(worker.slot()?.state).toBe("stopped");
    expect(worker.slot()?.qaSessionLeaseId).toBeNull();
    expect(worker.receipt.inactiveMailbox).toBe(true);
  });
});
