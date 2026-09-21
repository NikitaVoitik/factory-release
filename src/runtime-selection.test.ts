import { describe, expect, it } from "vitest";
import { parseRuntimeSelection } from "./runtime-selection.ts";

describe("parseRuntimeSelection", () => {
  it.each([
    { client: "local", backend: "local" },
    { client: "local", backend: "staging" },
    { client: "staging", backend: "staging" },
  ])("accepts client=$client with backend=$backend", ({ client, backend }) => {
    expect(parseRuntimeSelection(client, backend)).toEqual({ client, backend });
  });

  it("defaults both runtime groups to local", () => {
    expect(parseRuntimeSelection(undefined, undefined)).toEqual({
      client: "local",
      backend: "local",
    });
  });

  it("rejects unknown runtime targets", () => {
    expect(() => parseRuntimeSelection("preview", "staging")).toThrow("Invalid type");
  });

  it("rejects a staging client with a local backend", () => {
    expect(() => parseRuntimeSelection("staging", "local")).toThrow(
      "A local backend requires a local client",
    );
  });
});
