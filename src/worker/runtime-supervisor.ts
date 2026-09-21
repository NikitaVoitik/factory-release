import { spawn } from "node:child_process";
import { join } from "node:path";
import * as v from "valibot";
import type { RuntimeSelection } from "../runtime-selection.ts";

const PROCESS_SPEC_SCHEMA = v.object({
  executable: v.pipe(v.string(), v.nonEmpty()),
  args: v.optional(v.array(v.string()), []),
  cwd: v.pipe(v.string(), v.nonEmpty()),
  environment: v.optional(v.record(v.string(), v.string())),
});

const ENDPOINT_SCHEMA = v.object({
  url: v.pipe(v.string(), v.url()),
  readinessUrl: v.pipe(v.string(), v.url()),
});

const RUNTIME_CONFIGURATION_SCHEMA = v.object({
  local: v.optional(
    v.object({
      client: v.optional(
        v.object({
          process: PROCESS_SPEC_SCHEMA,
          web: ENDPOINT_SCHEMA,
        }),
      ),
      backend: v.optional(
        v.object({
          server: PROCESS_SPEC_SCHEMA,
          parser: PROCESS_SPEC_SCHEMA,
          api: ENDPOINT_SCHEMA,
        }),
      ),
    }),
  ),
  staging: v.optional(
    v.object({
      web: ENDPOINT_SCHEMA,
      api: ENDPOINT_SCHEMA,
    }),
  ),
});

export interface RuntimeProcessSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export interface RuntimeEndpoint {
  readonly url: string;
  readonly readinessUrl: string;
}

export interface RuntimeConfiguration {
  readonly local?: {
    readonly client?: {
      readonly process: RuntimeProcessSpec;
      readonly web: RuntimeEndpoint;
    };
    readonly backend?: {
      readonly server: RuntimeProcessSpec;
      readonly parser: RuntimeProcessSpec;
      readonly api: RuntimeEndpoint;
    };
  };
  readonly staging?: {
    readonly web: RuntimeEndpoint;
    readonly api: RuntimeEndpoint;
  };
}

export interface ResolvedRuntime {
  readonly webUrl: string;
  readonly apiUrl: string;
}

export interface RunningRuntime extends ResolvedRuntime {
  stop(): Promise<void>;
}

export interface RuntimeSupervisor {
  start(selection: RuntimeSelection): Promise<RunningRuntime>;
}

export interface RuntimeProcess {
  stop(): Promise<void>;
}

export interface RuntimeProcessSpawner {
  spawn(spec: RuntimeProcessSpec): Promise<RuntimeProcess>;
}

export interface ReadinessProbe {
  wait(readinessUrl: string): Promise<void>;
}

export class LocalRuntimeSupervisor implements RuntimeSupervisor {
  private readonly configuration: RuntimeConfiguration;
  private readonly processSpawner: RuntimeProcessSpawner;
  private readonly readinessProbe: ReadinessProbe;

  constructor(
    configuration: RuntimeConfiguration,
    processSpawner: RuntimeProcessSpawner = new NodeRuntimeProcessSpawner(),
    readinessProbe: ReadinessProbe = new HttpReadinessProbe(),
  ) {
    this.configuration = configuration;
    this.processSpawner = processSpawner;
    this.readinessProbe = readinessProbe;
  }

  async start(selection: RuntimeSelection): Promise<RunningRuntime> {
    const client = this.resolveClient(selection.client);
    const backend = this.resolveBackend(selection.backend);
    const processes: RuntimeProcess[] = [];

    try {
      if (client.process) {
        processes.push(
          await this.processSpawner.spawn({
            ...client.process,
            environment: {
              ...client.process.environment,
              NEXT_PUBLIC_API_URL:
                client.process.environment?.NEXT_PUBLIC_API_URL ?? backend.api.url,
              NEXT_PUBLIC_APP_URL: client.endpoint.url,
            },
          }),
        );
      }

      if (backend.processes) {
        processes.push(await this.processSpawner.spawn(backend.processes.server));
        processes.push(await this.processSpawner.spawn(backend.processes.parser));
      }

      await Promise.all(
        [client.endpoint.readinessUrl, backend.api.readinessUrl].map(async (readinessUrl) =>
          this.readinessProbe.wait(readinessUrl),
        ),
      );
    } catch (error) {
      await stopProcesses(processes);
      throw error;
    }

    let stopped = false;

    return {
      webUrl: client.endpoint.url,
      apiUrl: backend.api.url,
      stop: async () => {
        if (stopped) {
          return;
        }

        stopped = true;
        await stopProcesses(processes);
      },
    };
  }

  private resolveClient(target: RuntimeSelection["client"]) {
    if (target === "local") {
      const client = this.configuration.local?.client;

      if (!client) {
        throw new Error("Local client runtime is not configured");
      }

      return { process: client.process, endpoint: client.web };
    }

    const staging = this.configuration.staging;

    if (!staging) {
      throw new Error("Staging runtime is not configured");
    }

    return { process: null, endpoint: staging.web };
  }

  private resolveBackend(target: RuntimeSelection["backend"]) {
    if (target === "local") {
      const backend = this.configuration.local?.backend;

      if (!backend) {
        throw new Error("Local backend runtime is not configured");
      }

      return {
        processes: {
          server: backend.server,
          parser: backend.parser,
        },
        api: backend.api,
      };
    }

    const staging = this.configuration.staging;

    if (!staging) {
      throw new Error("Staging runtime is not configured");
    }

    return {
      processes: null,
      api: staging.api,
    };
  }
}

export class NodeRuntimeProcessSpawner implements RuntimeProcessSpawner {
  async spawn(spec: RuntimeProcessSpec): Promise<RuntimeProcess> {
    const child = spawn(spec.executable, spec.args, {
      cwd: spec.cwd,
      env: {
        ...process.env,
        ...spec.environment,
      },
      stdio: "inherit",
    });

    let exited = false;

    const exit = new Promise<void>((resolve) => {
      child.once("exit", () => {
        exited = true;
        resolve();
      });
    });

    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    return {
      stop: async () => {
        if (!exited) {
          child.kill();

          const forceKill = new Promise<void>((resolve) => {
            const timeout = setTimeout(() => {
              if (!exited) {
                child.kill("SIGKILL");
              }

              resolve();
            }, 5_000);

            timeout.unref();
            void exit.then(() => {
              clearTimeout(timeout);
              resolve();

              return undefined;
            });
          });

          await Promise.race([exit, forceKill]);
        }

        await exit;
      },
    };
  }
}

export class HttpReadinessProbe implements ReadinessProbe {
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;

  constructor(fetchImplementation: typeof fetch = fetch, timeoutMs = 30_000, intervalMs = 200) {
    this.fetch = fetchImplementation;
    this.timeoutMs = timeoutMs;
    this.intervalMs = intervalMs;
  }

  async wait(readinessUrl: string): Promise<void> {
    await this.waitUntil(readinessUrl, Date.now() + this.timeoutMs);
  }

  private async waitUntil(readinessUrl: string, deadline: number): Promise<void> {
    if (Date.now() >= deadline) {
      throw new Error(`Runtime did not become ready: ${readinessUrl}`);
    }

    try {
      const response = await this.fetch(readinessUrl, {
        signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
      });

      if (response.ok) {
        return;
      }
    } catch {
      // A selected local process can legitimately be unavailable while it starts.
    }

    await delay(this.intervalMs);
    await this.waitUntil(readinessUrl, deadline);
  }
}

export function parseRuntimeConfiguration(serialized: string): RuntimeConfiguration {
  return v.parse(RUNTIME_CONFIGURATION_SCHEMA, JSON.parse(serialized));
}

export function createProductRuntimeConfiguration(
  workspaceRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
): RuntimeConfiguration {
  const stagingWebUrl = optionalUrl(environment.FACTORY_QA_STAGING_WEB_URL);
  const stagingApiUrl = optionalUrl(environment.FACTORY_QA_STAGING_API_URL);
  const apiHealthPath = environment.FACTORY_QA_API_HEALTH_PATH ?? "/health";

  if (!apiHealthPath.startsWith("/")) {
    throw new Error("FACTORY_QA_API_HEALTH_PATH must start with /");
  }

  if ((stagingWebUrl === null) !== (stagingApiUrl === null)) {
    throw new Error("Staging web and API URLs must be configured together");
  }

  const local: NonNullable<RuntimeConfiguration["local"]> = {
    client: {
      process: {
        executable: "pnpm",
        args: ["dev"],
        cwd: join(workspaceRoot, "client"),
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
        cwd: join(workspaceRoot, "server"),
      },
      parser: {
        executable: "npm",
        args: ["run", "dev"],
        cwd: join(workspaceRoot, "parser"),
      },
      api: {
        url: "http://127.0.0.1:3000",
        readinessUrl: `http://127.0.0.1:3000${apiHealthPath}`,
      },
    },
  };

  if (!stagingWebUrl || !stagingApiUrl) {
    return { local };
  }

  return {
    local,
    staging: {
      web: {
        url: stagingWebUrl,
        readinessUrl: stagingWebUrl,
      },
      api: {
        url: stagingApiUrl,
        readinessUrl: `${stagingApiUrl}${apiHealthPath}`,
      },
    },
  };
}

async function stopProcesses(processes: readonly RuntimeProcess[]): Promise<void> {
  await Promise.all(processes.toReversed().map(async (process) => process.stop()));
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function optionalUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  const url = new URL(value);

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Runtime URL must use HTTP or HTTPS: ${value}`);
  }

  return url.toString().replace(/\/$/u, "");
}
