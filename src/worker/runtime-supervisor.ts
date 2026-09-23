import type { RuntimeSelection } from "../runtime-selection.ts";

export interface RuntimeEndpoint {
  readonly url: string;
  readonly readinessUrl: string;
}

export interface RuntimeConfiguration {
  readonly local: {
    readonly web: RuntimeEndpoint;
    readonly api: RuntimeEndpoint;
  };
  readonly staging?: {
    readonly web: RuntimeEndpoint;
    readonly api: RuntimeEndpoint;
  };
}

export interface ResolvedRuntime {
  readonly web: RuntimeEndpoint;
  readonly api: RuntimeEndpoint;
}

export interface ReadinessProbe {
  wait(readinessUrl: string): Promise<void>;
}

export interface RuntimePolicy {
  resolve(selection: RuntimeSelection): ResolvedRuntime;
  verify(runtime: ResolvedRuntime): Promise<void>;
}

export class ProductRuntimePolicy implements RuntimePolicy {
  private readonly configuration: RuntimeConfiguration;
  private readonly readinessProbe: ReadinessProbe;

  constructor(
    configuration: RuntimeConfiguration,
    readinessProbe: ReadinessProbe = new HttpReadinessProbe(),
  ) {
    this.configuration = configuration;
    this.readinessProbe = readinessProbe;
  }

  resolve(selection: RuntimeSelection): ResolvedRuntime {
    return {
      web: this.resolveTarget(selection.client, "web"),
      api: this.resolveTarget(selection.backend, "api"),
    };
  }

  async verify(runtime: ResolvedRuntime): Promise<void> {
    await Promise.all([
      this.readinessProbe.wait(runtime.web.readinessUrl),
      this.readinessProbe.wait(runtime.api.readinessUrl),
    ]);
  }

  private resolveTarget(
    target: RuntimeSelection["client"],
    endpoint: "web" | "api",
  ): RuntimeEndpoint {
    if (target === "local") {
      return this.configuration.local[endpoint];
    }

    const staging = this.configuration.staging;

    if (!staging) {
      throw new Error("Staging runtime is not configured");
    }

    return staging[endpoint];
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
      await delay(this.intervalMs);

      return this.waitUntil(readinessUrl, deadline);
    }

    await delay(this.intervalMs);
    await this.waitUntil(readinessUrl, deadline);
  }
}

export function createProductRuntimeConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): RuntimeConfiguration {
  const stagingWebUrl = optionalUrl(environment.FACTORY_QA_STAGING_WEB_URL);
  const stagingApiUrl = optionalUrl(environment.FACTORY_QA_STAGING_API_URL);
  const localWebPort = localPort(environment.FACTORY_QA_LOCAL_WEB_PORT, 3001);
  const localApiPort = localPort(environment.FACTORY_QA_LOCAL_API_PORT, 3000);
  const apiHealthPath = environment.FACTORY_QA_API_HEALTH_PATH ?? "/health";

  if (
    !apiHealthPath.startsWith("/") ||
    apiHealthPath.startsWith("//") ||
    apiHealthPath.includes("?") ||
    apiHealthPath.includes("#")
  ) {
    throw new Error(
      "FACTORY_QA_API_HEALTH_PATH must be an absolute path without a query or fragment",
    );
  }

  if ((stagingWebUrl === null) !== (stagingApiUrl === null)) {
    throw new Error("Staging web and API URLs must be configured together");
  }

  if (localWebPort === localApiPort) {
    throw new Error("FACTORY_QA_LOCAL_WEB_PORT and FACTORY_QA_LOCAL_API_PORT must differ");
  }

  const localWebUrl = `http://127.0.0.1:${localWebPort}`;
  const localApiUrl = `http://127.0.0.1:${localApiPort}`;

  const local = {
    web: {
      url: localWebUrl,
      readinessUrl: localWebUrl,
    },
    api: {
      url: localApiUrl,
      readinessUrl: composeHealthUrl(localApiUrl, apiHealthPath),
    },
  };

  return stagingWebUrl && stagingApiUrl
    ? {
        local,
        staging: {
          web: { url: stagingWebUrl, readinessUrl: stagingWebUrl },
          api: { url: stagingApiUrl, readinessUrl: composeHealthUrl(stagingApiUrl, apiHealthPath) },
        },
      }
    : { local };
}

function localPort(value: string | undefined, fallback: number): number {
  const port = Number(value ?? fallback);

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Local QA ports must be integers from 1 through 65535");
  }

  return port;
}

function optionalUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  const url = new URL(value);

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "Staging runtime URLs must use HTTP(S) without credentials, a query, or a fragment",
    );
  }

  return url.toString().replace(/\/$/u, "");
}

function composeHealthUrl(base: string, healthPath: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/u, "")}${healthPath}`;

  return url.toString();
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
