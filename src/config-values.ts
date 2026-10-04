type QaEnvironment = Partial<Record<"QA_API_HEALTH_PATH" | "QA_API_URL" | "QA_WEB_URL", string>>;

type NotionPollingEnvironment = Partial<
  Record<
    "NOTION_ACCESS_TOKEN" | "NOTION_TASKS_DATA_SOURCE_ID" | "FACTORY_NOTION_POLL_INTERVAL_MS",
    string
  >
>;

export const DEFAULT_QA_WORKER_IDLE_TIMEOUT_MS = 120_000;

export function createQaWorkerConfig(
  environment: Partial<Record<"FACTORY_QA_WORKER_IDLE_TIMEOUT_MS", string>> = process.env,
) {
  const value =
    environment.FACTORY_QA_WORKER_IDLE_TIMEOUT_MS ?? String(DEFAULT_QA_WORKER_IDLE_TIMEOUT_MS);

  const idleTimeoutMs = Number(value);

  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(idleTimeoutMs)) {
    throw new Error("FACTORY_QA_WORKER_IDLE_TIMEOUT_MS must be a nonnegative safe integer");
  }

  return Object.freeze({ idleTimeoutMs });
}

function requiredUrl(
  environment: QaEnvironment,
  name: "QA_WEB_URL" | "QA_API_URL",
  fallback: string,
): string {
  const value = environment[name] || fallback;

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL, received: ${value}`);
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${name} must use http or https, received: ${value}`);
  }

  return url.toString().replace(/\/$/, "");
}

function path(environment: QaEnvironment, name: "QA_API_HEALTH_PATH", fallback: string): string {
  const value = environment[name] || fallback;

  if (!value.startsWith("/")) {
    throw new Error(`${name} must start with "/", received: ${value}`);
  }

  return value;
}

export function createQaConfig(environment: QaEnvironment = process.env) {
  return Object.freeze({
    webUrl: requiredUrl(environment, "QA_WEB_URL", "http://localhost:3001"),
    apiUrl: requiredUrl(environment, "QA_API_URL", "http://localhost:3000"),
    apiHealthPath: path(environment, "QA_API_HEALTH_PATH", "/health"),
  });
}

export function createNotionPollingConfig(environment: NotionPollingEnvironment = process.env) {
  const token = environment.NOTION_ACCESS_TOKEN;
  const dataSourceId = environment.NOTION_TASKS_DATA_SOURCE_ID;

  if (token && !dataSourceId) {
    throw new Error(
      "NOTION_TASKS_DATA_SOURCE_ID is required when NOTION_ACCESS_TOKEN is configured",
    );
  }

  if (!token && dataSourceId) {
    throw new Error(
      "NOTION_ACCESS_TOKEN is required when NOTION_TASKS_DATA_SOURCE_ID is configured",
    );
  }

  const intervalMs = Number(environment.FACTORY_NOTION_POLL_INTERVAL_MS ?? "30000");

  if (!Number.isInteger(intervalMs) || intervalMs < 100) {
    throw new Error("FACTORY_NOTION_POLL_INTERVAL_MS must be an integer of at least 100");
  }

  return Object.freeze({ token, dataSourceId, intervalMs });
}
