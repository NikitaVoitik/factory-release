import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { qaArtifactDirectory } from "./local-qa-process-launcher.ts";

describe("local QA artifact directory", () => {
  it("isolates artifacts by task and attempt without allowing path traversal", () => {
    expect(qaArtifactDirectory("/factory/artifacts", "../task/1", "../attempt/2")).toBe(
      resolve("/factory/artifacts", "task-..%2Ftask%2F1", "attempt-..%2Fattempt%2F2"),
    );
  });
});
