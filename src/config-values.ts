type QaEnvironment = Partial<Record<"QA_API_HEALTH_PATH" | "QA_API_URL" | "QA_WEB_URL", string>>;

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
    apiHealthPath: path(environment, "QA_API_HEALTH_PATH", "/api/health"),
  });
}
