import "server-only";

/**
 * Call the Factory control plane with the server-side management credential.
 * Returns null when the panel is not configured; throws on an unsafe origin.
 */
export async function callFactory(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeout?: number } = {},
): Promise<Response | null> {
  const origin = process.env.FACTORY_API_ORIGIN,
    token = process.env.FACTORY_CONTROL_PLANE_TOKEN;

  if (!origin || !token) {
    return null;
  }

  const url = new URL(origin);

  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)))
  ) {
    throw new Error("Invalid Factory API origin");
  }

  return await fetch(new URL("/control-plane/v1/" + path, url), {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${token}`, ...init.headers },
    body: init.body,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(init.timeout ?? 20_000),
  });
}
