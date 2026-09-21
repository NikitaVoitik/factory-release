import { describe, expect, it } from "vitest";
import {
  createProductRuntimeConfiguration,
  LocalRuntimeSupervisor,
  parseRuntimeConfiguration,
  type ReadinessProbe,
  type RuntimeConfiguration,
  type RuntimeProcess,
  type RuntimeProcessSpawner,
  type RuntimeProcessSpec,
} from "./runtime-supervisor.ts";

describe("LocalRuntimeSupervisor", () => {
  it.each([
    {
      selection: { client: "local", backend: "local" },
      processes: ["client", "server", "parser"],
      readiness: ["http://local-web/ready", "http://local-api/ready"],
      urls: {
        webUrl: "http://local-web",
        apiUrl: "http://local-api",
      },
    },
    {
      selection: { client: "local", backend: "staging" },
      processes: ["client"],
      readiness: ["http://local-web/ready", "https://staging-api/ready"],
      urls: {
        webUrl: "http://local-web",
        apiUrl: "https://staging-api",
      },
    },
    {
      selection: { client: "staging", backend: "staging" },
      processes: [],
      readiness: ["https://staging-web/ready", "https://staging-api/ready"],
      urls: {
        webUrl: "https://staging-web",
        apiUrl: "https://staging-api",
      },
    },
  ] as const)(
    "starts client=$selection.client and backend=$selection.backend",
    async ({ selection, processes, readiness, urls }) => {
      const spawner = new RecordingSpawner();
      const probe = new RecordingProbe();
      const supervisor = new LocalRuntimeSupervisor(runtimeConfiguration(), spawner, probe);

      const running = await supervisor.start(selection);

      expect(spawner.started).toEqual(processes);
      expect(probe.urls).toEqual(readiness);
      expect(running).toMatchObject(urls);

      await running.stop();
      await running.stop();

      expect(spawner.stopped).toEqual(processes.toReversed());
    },
  );

  it("stops the whole backend group when parser startup fails", async () => {
    const spawner = new RecordingSpawner("parser");

    const supervisor = new LocalRuntimeSupervisor(
      runtimeConfiguration(),
      spawner,
      new RecordingProbe(),
    );

    await expect(supervisor.start({ client: "local", backend: "local" })).rejects.toThrow(
      "Could not start parser",
    );
    expect(spawner.started).toEqual(["client", "server", "parser"]);
    expect(spawner.stopped).toEqual(["server", "client"]);
  });

  it("stops all selected processes when readiness fails", async () => {
    const spawner = new RecordingSpawner();

    const supervisor = new LocalRuntimeSupervisor(
      runtimeConfiguration(),
      spawner,
      new RecordingProbe("http://local-api/ready"),
    );

    await expect(supervisor.start({ client: "local", backend: "local" })).rejects.toThrow(
      "Not ready: http://local-api/ready",
    );
    expect(spawner.stopped).toEqual(["parser", "server", "client"]);
  });

  it("rejects a selected runtime group without configuration", async () => {
    const supervisor = new LocalRuntimeSupervisor({}, new RecordingSpawner(), new RecordingProbe());

    await expect(supervisor.start({ client: "local", backend: "staging" })).rejects.toThrow(
      "Local client runtime is not configured",
    );
  });

  it("points a local client at the selected backend", async () => {
    const spawner = new RecordingSpawner();

    const supervisor = new LocalRuntimeSupervisor(
      runtimeConfiguration(),
      spawner,
      new RecordingProbe(),
    );

    await supervisor.start({ client: "local", backend: "staging" });

    expect(spawner.specs[0]).toMatchObject({
      executable: "client",
      environment: {
        NEXT_PUBLIC_API_URL: "https://staging-api",
        NEXT_PUBLIC_APP_URL: "http://local-web",
      },
    });
  });

  it("preserves a configured same-origin API proxy for the local client", async () => {
    const spawner = new RecordingSpawner();
    const baseConfiguration = runtimeConfiguration();
    const baseClient = baseConfiguration.local?.client;

    if (!baseClient) {
      throw new Error("Test runtime configuration is missing a local client");
    }

    const configuration: RuntimeConfiguration = {
      ...baseConfiguration,
      local: {
        ...baseConfiguration.local,
        client: {
          ...baseClient,
          process: {
            ...baseClient.process,
            environment: {
              NEXT_PUBLIC_API_URL: "/api/proxy",
              BACKEND_URL: "https://staging-api",
              NEXT_PUBLIC_BACKEND_URL: "https://staging-api",
            },
          },
        },
      },
    };

    const supervisor = new LocalRuntimeSupervisor(configuration, spawner, new RecordingProbe());

    await supervisor.start({ client: "local", backend: "staging" });

    expect(spawner.specs[0]).toMatchObject({
      environment: {
        NEXT_PUBLIC_API_URL: "/api/proxy",
        BACKEND_URL: "https://staging-api",
        NEXT_PUBLIC_BACKEND_URL: "https://staging-api",
        NEXT_PUBLIC_APP_URL: "http://local-web",
      },
    });
  });
});

describe("parseRuntimeConfiguration", () => {
  it("parses process commands and endpoints", () => {
    expect(parseRuntimeConfiguration(JSON.stringify(runtimeConfiguration()))).toEqual(
      runtimeConfiguration(),
    );
  });

  it("rejects shell command strings in place of structured process specs", () => {
    expect(() =>
      parseRuntimeConfiguration(
        JSON.stringify({
          local: {
            client: {
              process: "pnpm dev",
              web: endpoint("http://local-web"),
            },
          },
        }),
      ),
    ).toThrow("Invalid type");
  });
});

describe("createProductRuntimeConfiguration", () => {
  it("configures the real local commands and an optional staging deployment", () => {
    expect(
      createProductRuntimeConfiguration("/factory/workspaces", {
        FACTORY_QA_STAGING_WEB_URL: "https://staging.example.com/",
        FACTORY_QA_STAGING_API_URL: "https://api.staging.example.com/",
        FACTORY_QA_API_HEALTH_PATH: "/api/health",
      }),
    ).toEqual({
      local: {
        client: {
          process: {
            executable: "pnpm",
            args: ["dev"],
            cwd: "/factory/workspaces/client",
          },
          web: {
            url: "http://127.0.0.1:3001",
            readinessUrl: "http://127.0.0.1:3001",
          },
        },
        backend: {
          server: {
            executable: "npm",
            args: ["run", "start:dev"],
            cwd: "/factory/workspaces/server",
          },
          parser: {
            executable: "npm",
            args: ["run", "dev"],
            cwd: "/factory/workspaces/parser",
          },
          api: {
            url: "http://127.0.0.1:3000",
            readinessUrl: "http://127.0.0.1:3000/api/health",
          },
        },
      },
      staging: {
        web: {
          url: "https://staging.example.com",
          readinessUrl: "https://staging.example.com",
        },
        api: {
          url: "https://api.staging.example.com",
          readinessUrl: "https://api.staging.example.com/api/health",
        },
      },
    });
  });

  it("requires staging web and API URLs together", () => {
    expect(() =>
      createProductRuntimeConfiguration("/factory/workspaces", {
        FACTORY_QA_STAGING_WEB_URL: "https://staging.example.com",
      }),
    ).toThrow("Staging web and API URLs must be configured together");
  });
});

class RecordingSpawner implements RuntimeProcessSpawner {
  readonly started: string[] = [];
  readonly stopped: string[] = [];
  readonly specs: RuntimeProcessSpec[] = [];
  private readonly failingExecutable: string | undefined;

  constructor(failingExecutable?: string) {
    this.failingExecutable = failingExecutable;
  }

  async spawn(spec: RuntimeProcessSpec): Promise<RuntimeProcess> {
    this.started.push(spec.executable);
    this.specs.push(spec);

    if (spec.executable === this.failingExecutable) {
      throw new Error(`Could not start ${spec.executable}`);
    }

    return {
      stop: async () => {
        this.stopped.push(spec.executable);
      },
    };
  }
}

class RecordingProbe implements ReadinessProbe {
  readonly urls: string[] = [];
  private readonly failingUrl: string | undefined;

  constructor(failingUrl?: string) {
    this.failingUrl = failingUrl;
  }

  async wait(readinessUrl: string): Promise<void> {
    this.urls.push(readinessUrl);

    if (readinessUrl === this.failingUrl) {
      throw new Error(`Not ready: ${readinessUrl}`);
    }
  }
}

function runtimeConfiguration(): RuntimeConfiguration {
  return {
    local: {
      client: {
        process: processSpec("client"),
        web: endpoint("http://local-web"),
      },
      backend: {
        server: processSpec("server"),
        parser: processSpec("parser"),
        api: endpoint("http://local-api"),
      },
    },
    staging: {
      web: endpoint("https://staging-web"),
      api: endpoint("https://staging-api"),
    },
  };
}

function processSpec(executable: string): RuntimeProcessSpec {
  return {
    executable,
    args: ["start"],
    cwd: `/workspaces/${executable}`,
  };
}

function endpoint(url: string) {
  return {
    url,
    readinessUrl: `${url}/ready`,
  };
}
