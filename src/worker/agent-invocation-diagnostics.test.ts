import { expect, it } from "vitest";
import { parseInvocationDiagnosticMetadata } from "./agent-invocation-diagnostics.ts";

const validMetadata = {
  version: 1,
  invocationId: "ebcf11fd-a4dc-4dfb-a159-f68fe6a65f9b",
  identity: { kind: "selection" },
  startedAt: "2026-10-06T10:00:00.000Z",
  finishedAt: "2026-10-06T10:00:01.000Z",
  durationMs: 1000,
  exitCode: 1,
  signal: null,
  spawnError: null,
  stdinError: false,
  timedOut: false,
  interrupted: false,
  stdout: { file: "stdout.log", bytes: 0, storedBytes: 0, truncated: false },
  stderr: { file: "stderr.log", bytes: 0, storedBytes: 0, truncated: false },
  finalReply: "missing",
  diagnosticStatus: "complete",
};

it("accepts a complete code-owned summary for publication", () => {
  expect(parseInvocationDiagnosticMetadata(JSON.stringify(validMetadata))).toEqual(validMetadata);
});

it.each([
  JSON.stringify({ ...validMetadata, invocationId: "../../escape" }),
  JSON.stringify({ ...validMetadata, privateOutput: "do not echo this" }),
  "not json",
])("rejects untrusted publisher metadata without echoing it", (text) => {
  expect(() => parseInvocationDiagnosticMetadata(text)).toThrow(
    "Invalid invocation diagnostic metadata",
  );
});
