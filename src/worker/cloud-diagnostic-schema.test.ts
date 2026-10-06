import { expect, test } from "vitest";
import { parseCloudDiagnosticTrace } from "./cloud-diagnostic-schema.ts";

// Private publisher admission: reject unconstrained text, unknown metadata,
// invalid identity, unbounded stages and malformed timing before uploading.
const trace = {
  version: 1,
  identity: {
    factoryConversationId: "f9416149-0fc5-4f6f-a226-bbc8f90b2734",
    factoryTurnId: "fb0f86b5-48d5-45e9-af12-a3e1fe6d2e29",
    remoteThreadId: "remote-thread",
    remoteTurnId: "remote-turn",
  },
  startedAt: "2026-10-06T10:00:00.000Z",
  finishedAt: "2026-10-06T10:00:01.000Z",
  durationMs: 1000,
  providerStatus: "completed",
  outcome: "failed",
  cliSummaryMeaning: "last-command-not-remote-verdict",
  droppedStages: 0,
  stages: [
    {
      stage: "complete",
      startedAt: "2026-10-06T10:00:00.000Z",
      finishedAt: "2026-10-06T10:00:01.000Z",
      durationMs: 1000,
      category: "database",
      cli: null,
    },
  ],
};

test("Cloud trace validates completion observation independently of DB finalization", () => {
  expect(parseCloudDiagnosticTrace(JSON.stringify(trace))).toEqual(trace);
});

test.each([
  { ...trace, privateError: "SYNTHETIC-PRIVATE" },
  { ...trace, identity: { ...trace.identity, remoteThreadId: "https://private.invalid/user" } },
  { ...trace, stages: [{ ...trace.stages[0], category: "SYNTHETIC-PRIVATE" }] },
  { ...trace, stages: Array.from({ length: 129 }, () => trace.stages[0]) },
  { ...trace, durationMs: -1 },
  { ...trace, stages: [{ ...trace.stages[0], finishedAt: "bad timestamp" }] },
])("Cloud trace rejects unsafe or unbounded metadata without echoing it: %#", (invalid) => {
  expect(() => parseCloudDiagnosticTrace(JSON.stringify(invalid))).toThrow(
    "Invalid Cloud diagnostic trace",
  );
});
