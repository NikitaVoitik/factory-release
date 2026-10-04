import { expect, test } from "@playwright/test";
import { withOfflineWarmQa } from "./fixtures/offline-warm-qa.ts";

// Exercise the deployed resident executable, not the retired one-shot software
// worker: mailbox -> boot -> work -> native child -> checkpoint -> cleanup.
test("reusable worker verifies HTTPS, boots, executes QA and acknowledges verified cleanup", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("success", testInfo, async (worker) => {
    const result = await worker.start();
    expect(result.reply).toBe("WARM_OK");
    expect(worker.slot()?.state).toBe("idle");
    expect(worker.lease()?.status).toBe("completed");
    expect(await worker.nativeTurns()).toBe(1);
    expect(worker.receipt.actions).toEqual([
      { action: "boot", status: 204 },
      { action: "work", status: 200 },
      { action: "complete", status: 204 },
      { action: "cleanup", status: 204 },
    ]);
    expect(worker.receipt.checkpointWrites).toBe(1);
    expect(worker.receipt.checkpointReads).toBe(1);
    expect(worker.receipt.clears).toBe(1);
    expect(worker.receipt.stops).toBe(0);
  });
});

test("rejected boot cannot start the QA agent or deliver a checkpoint", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("wrong-version", testInfo, async (worker) => {
    const settlement = worker.start();
    expect(await worker.exit()).toBe(1);
    await expect(settlement).rejects.toThrow("QA invocation is blocked");
    expect(worker.slot()?.state).toBe("quarantined");
    expect(worker.lease()?.status).toBe("blocked");
    expect(await worker.nativeTurns()).toBe(0);
    expect(worker.receipt.actions).toEqual([
      { action: "boot", status: 409 },
      { action: "blocked", status: 401 },
    ]);
    expect(worker.receipt.checkpointWrites).toBe(0);
    expect(worker.receipt.clears).toBe(0);
    expect(worker.receipt.stops).toBe(0);
  });
});

test("a native child crash after boot leaves the QA lease owned without cleanup", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("child-crash", testInfo, async (worker) => {
    const settlement = worker.start();
    expect(await worker.exit()).toBe(1);
    await expect(settlement).rejects.toThrow("QA invocation is blocked");
    expect(await worker.nativeTurns()).toBe(1);
    expect(worker.slot()?.state).toBe("quarantined");
    expect(worker.slot()?.qaSessionLeaseId).toBe(worker.lease()?.id);
    expect(worker.lease()?.status).toBe("blocked");
    expect(worker.receipt.actions).toEqual([
      { action: "boot", status: 204 },
      { action: "work", status: 200 },
      { action: "blocked", status: 204 },
    ]);
    expect(worker.receipt.checkpointWrites).toBe(0);
    expect(worker.receipt.clears).toBe(0);
    expect(worker.receipt.stops).toBe(0);
  });
});

test("an untrusted HTTPS coordinator prevents boot, work fetch and QA execution", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("untrusted-tls", testInfo, async (worker) => {
    void worker.start();
    expect(await worker.exit()).toBe(1);
    expect(worker.receipt.mailboxReads).toBe(1);
    expect(worker.receipt.actions).toEqual([]);
    expect(await worker.nativeTurns()).toBe(0);
    expect(worker.slot()?.state).toBe("starting");
    expect(worker.slot()?.qaSessionLeaseId).toBe(worker.lease()?.id);
    expect(worker.receipt.checkpointWrites).toBe(0);
    expect(worker.receipt.clears).toBe(0);
  });
});

test("disabled TLS verification is rejected before reading the mailbox", async ({
  request: _request,
}, testInfo) => {
  await withOfflineWarmQa("disabled-tls", testInfo, async (worker) => {
    void worker.start();
    expect(await worker.exit()).toBe(1);
    expect(worker.receipt.mailboxReads).toBe(0);
    expect(worker.receipt.actions).toEqual([]);
    expect(await worker.nativeTurns()).toBe(0);
    expect(worker.slot()?.state).toBe("starting");
    expect(worker.receipt.checkpointWrites).toBe(0);
    expect(worker.receipt.clears).toBe(0);
  });
});
