import { describe, expect, it } from "vitest";
import { createQaConfig } from "./config-values.ts";

describe("createQaConfig", () => {
  it("provides local defaults", () => {
    expect(createQaConfig({})).toEqual({
      apiHealthPath: "/api/health",
      apiUrl: "http://localhost:3000",
      webUrl: "http://localhost:3001",
    });
  });

  it("uses configured URLs and removes their trailing slash", () => {
    expect(
      createQaConfig({
        QA_API_HEALTH_PATH: "/internal/health",
        QA_API_URL: "https://api.example.com/",
        QA_WEB_URL: "https://app.example.com/",
      }),
    ).toEqual({
      apiHealthPath: "/internal/health",
      apiUrl: "https://api.example.com",
      webUrl: "https://app.example.com",
    });
  });

  it.each(["QA_API_URL", "QA_WEB_URL"] as const)("rejects an invalid %s", (name) => {
    expect(() => createQaConfig({ [name]: "not a URL" })).toThrowError(
      new Error(`${name} must be an absolute http(s) URL, received: not a URL`),
    );
  });

  it.each(["ftp://api.example.com", "file:///tmp/product"])(
    "rejects a non-HTTP API URL: %s",
    (QA_API_URL) => {
      expect(() => createQaConfig({ QA_API_URL })).toThrowError(
        new Error(`QA_API_URL must use http or https, received: ${QA_API_URL}`),
      );
    },
  );

  it("requires the health path to start with a slash", () => {
    expect(() => createQaConfig({ QA_API_HEALTH_PATH: "health" })).toThrowError(
      new Error('QA_API_HEALTH_PATH must start with "/", received: health'),
    );
  });

  it("returns an immutable configuration", () => {
    expect(Object.isFrozen(createQaConfig({}))).toBe(true);
  });
});
