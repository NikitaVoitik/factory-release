import { describe, expect, it } from "vitest";
import {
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
      readiness: ["http://local-web/ready", "http://local-api/ready", "http://local-parser/ready"],
      urls: {
        webUrl: "http://local-web",
        apiUrl: "http://local-api",
        parserUrl: "http://local-parser",
      },
    },
    {
      selection: { client: "local", backend: "staging" },
      processes: ["client"],
      readiness: [
        "http://local-web/ready",
        "https://staging-api/ready",
        "https://staging-parser/ready",
      ],
      urls: {
        webUrl: "http://local-web",
        apiUrl: "https://staging-api",
        parserUrl: "https://staging-parser",
      },
    },
    {
      selection: { client: "staging", backend: "local" },
      processes: ["server", "parser"],
      readiness: [
        "https://staging-web/ready",
        "http://local-api/ready",
        "http://local-parser/ready",
      ],
      urls: {
        webUrl: "https://staging-web",
        apiUrl: "http://local-api",
        parserUrl: "http://local-parser",
      },
    },
    {
      selection: { client: "staging", backend: "staging" },
      processes: [],
      readiness: [
        "https://staging-web/ready",
        "https://staging-api/ready",
        "https://staging-parser/ready",
      ],
      urls: {
        webUrl: "https://staging-web",
        apiUrl: "https://staging-api",
        parserUrl: "https://staging-parser",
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

    await expect(supervisor.start({ client: "staging", backend: "local" })).rejects.toThrow(
      "Could not start parser",
    );
    expect(spawner.started).toEqual(["server", "parser"]);
    expect(spawner.stopped).toEqual(["server"]);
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

class RecordingSpawner implements RuntimeProcessSpawner {
  readonly started: string[] = [];
  readonly stopped: string[] = [];
  private readonly failingExecutable: string | undefined;

  constructor(failingExecutable?: string) {
    this.failingExecutable = failingExecutable;
  }

  async spawn(spec: RuntimeProcessSpec): Promise<RuntimeProcess> {
    this.started.push(spec.executable);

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
        parserEndpoint: endpoint("http://local-parser"),
      },
    },
    staging: {
      web: endpoint("https://staging-web"),
      api: endpoint("https://staging-api"),
      parser: endpoint("https://staging-parser"),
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
