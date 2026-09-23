import { describe, expect, it } from "vitest";
import {
  ProductRuntimePolicy,
  createProductRuntimeConfiguration,
  type ReadinessProbe,
} from "./runtime-supervisor.ts";

describe("ProductRuntimePolicy", () => {
  it.each([
    [
      { client: "local", backend: "local" } as const,
      "http://127.0.0.1:3001",
      "http://127.0.0.1:3000",
    ],
    [
      { client: "local", backend: "staging" } as const,
      "http://127.0.0.1:3001",
      "https://api.staging.test",
    ],
    [
      { client: "staging", backend: "staging" } as const,
      "https://staging.test",
      "https://api.staging.test",
    ],
  ])("resolves the selected local and staging policy", (selection, webUrl, apiUrl) => {
    const policy = new ProductRuntimePolicy(configuration());

    expect(policy.resolve(selection)).toMatchObject({
      web: { url: webUrl },
      api: { url: apiUrl },
    });
  });

  it("verifies both required endpoints", async () => {
    const probe = new RecordingProbe();
    const policy = new ProductRuntimePolicy(configuration(), probe);
    const runtime = policy.resolve({ client: "local", backend: "staging" });

    await policy.verify(runtime);

    expect(probe.urls).toEqual(["http://127.0.0.1:3001", "https://api.staging.test/ready"]);
  });

  it("builds the standard URL policy without process commands", () => {
    expect(
      createProductRuntimeConfiguration({
        FACTORY_QA_STAGING_WEB_URL: "https://staging.test/",
        FACTORY_QA_STAGING_API_URL: "https://api.staging.test/",
        FACTORY_QA_API_HEALTH_PATH: "/ready",
      }),
    ).toEqual(configuration());
  });

  it("uses configured local ports", () => {
    expect(
      createProductRuntimeConfiguration({
        FACTORY_QA_LOCAL_WEB_PORT: "43171",
        FACTORY_QA_LOCAL_API_PORT: "43172",
      }).local,
    ).toEqual({
      web: { url: "http://127.0.0.1:43171", readinessUrl: "http://127.0.0.1:43171" },
      api: {
        url: "http://127.0.0.1:43172",
        readinessUrl: "http://127.0.0.1:43172/health",
      },
    });
  });

  it.each([
    { FACTORY_QA_LOCAL_WEB_PORT: "0" },
    { FACTORY_QA_LOCAL_API_PORT: "65536" },
    { FACTORY_QA_LOCAL_WEB_PORT: "not-a-port" },
    { FACTORY_QA_LOCAL_WEB_PORT: "43171", FACTORY_QA_LOCAL_API_PORT: "43171" },
  ])("rejects invalid local ports", (environment) => {
    expect(() => createProductRuntimeConfiguration(environment)).toThrow(/PORT|ports/u);
  });

  it.each([
    {
      FACTORY_QA_STAGING_WEB_URL: "file:///tmp/app",
      FACTORY_QA_STAGING_API_URL: "https://api.test",
    },
    {
      FACTORY_QA_STAGING_WEB_URL: "ftp://web.test",
      FACTORY_QA_STAGING_API_URL: "https://api.test",
    },
    {
      FACTORY_QA_STAGING_WEB_URL: "https://web.test?token=value",
      FACTORY_QA_STAGING_API_URL: "https://api.test",
    },
    {
      FACTORY_QA_STAGING_WEB_URL: "https://web.test",
      FACTORY_QA_STAGING_API_URL: "https://api.test#fragment",
    },
    {
      FACTORY_QA_STAGING_WEB_URL: "https://user:password@web.test",
      FACTORY_QA_STAGING_API_URL: "https://api.test",
    },
    { FACTORY_QA_API_HEALTH_PATH: "/health?full=true" },
    { FACTORY_QA_API_HEALTH_PATH: "//other.test/health" },
  ])("rejects unsafe runtime URL configuration", (environment) => {
    expect(() => createProductRuntimeConfiguration(environment)).toThrow(/URL|HEALTH_PATH/u);
  });
});

class RecordingProbe implements ReadinessProbe {
  readonly urls: string[] = [];

  async wait(url: string): Promise<void> {
    this.urls.push(url);
  }
}

function configuration() {
  return {
    local: {
      web: { url: "http://127.0.0.1:3001", readinessUrl: "http://127.0.0.1:3001" },
      api: { url: "http://127.0.0.1:3000", readinessUrl: "http://127.0.0.1:3000/ready" },
    },
    staging: {
      web: { url: "https://staging.test", readinessUrl: "https://staging.test" },
      api: {
        url: "https://api.staging.test",
        readinessUrl: "https://api.staging.test/ready",
      },
    },
  };
}
