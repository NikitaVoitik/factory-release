import type { RuntimeSelection } from "../runtime-selection.ts";

export interface RuntimeEndpoint {
  readonly url: string;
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

export interface RuntimePolicy {
  resolve(selection: RuntimeSelection): ResolvedRuntime;
}

export class ProductRuntimePolicy implements RuntimePolicy {
  private readonly configuration: RuntimeConfiguration;

  constructor(configuration: RuntimeConfiguration) {
    this.configuration = configuration;
  }

  resolve(selection: RuntimeSelection): ResolvedRuntime {
    return {
      web: this.resolveTarget(selection.client, "web"),
      api: this.resolveTarget(selection.backend, "api"),
    };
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

export function createProductRuntimeConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): RuntimeConfiguration {
  const stagingWebUrl = optionalUrl(environment.FACTORY_QA_STAGING_WEB_URL);
  const stagingApiUrl = optionalUrl(environment.FACTORY_QA_STAGING_API_URL);
  const localWebPort = localPort(environment.FACTORY_QA_LOCAL_WEB_PORT, 3001);
  const localApiPort = localPort(environment.FACTORY_QA_LOCAL_API_PORT, 3000);

  if ((stagingWebUrl === null) !== (stagingApiUrl === null)) {
    throw new Error("Staging web and API URLs must be configured together");
  }

  if (localWebPort === localApiPort) {
    throw new Error("FACTORY_QA_LOCAL_WEB_PORT and FACTORY_QA_LOCAL_API_PORT must differ");
  }

  // Next.js dev only accepts dev resources from localhost by default; from
  // 127.0.0.1 it blocks HMR and the page never hydrates. Keep the API on the
  // same host so local auth cookies stay same-site.
  const localWebUrl = `http://localhost:${localWebPort}`;
  const localApiUrl = `http://localhost:${localApiPort}`;

  const local = {
    web: { url: localWebUrl },
    api: { url: localApiUrl },
  };

  return stagingWebUrl && stagingApiUrl
    ? {
        local,
        staging: {
          web: { url: stagingWebUrl },
          api: { url: stagingApiUrl },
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
