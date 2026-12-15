import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import next from "next";
import { jwtVerify, SignJWT } from "jose";
import * as v from "valibot";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Real production Next HTTP boundary; only outbound GitHub transport is replaced.
// Failure inventory: credentials/provider errors; wrong app/org; suspension; missing grants;
// pagination; anonymous/cross-origin start; missing/forged/expired/different-session state;
// substituted installation IDs. No Next modules or production functions are mocked.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const installation = {
  id: 42,
  app_id: 123,
  account: { login: "example-org", type: "Organization" },
  target_type: "Organization",
  suspended_at: null,
  repository_selection: "selected",
  permissions: { contents: "write", pull_requests: "write" },
};

const fetchMock = vi.fn<typeof fetch>();

const sessionSecret = "isolated-github-session-secret-1234567890";

const cookieJar = new Map<string, string>();

const app = next({ dev: false, dir: process.cwd() });

let server: Server;

let origin: string;

let request: typeof fetch;

let credentialDirectory: string;

beforeAll(async () => {
  await app.prepare();
  const handler = app.getRequestHandler();

  server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      res.statusCode = 500;
      res.end("Test server request failed");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());

  origin = `http://127.0.0.1:${address.port}`;
  request = globalThis.fetch;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await app.close();
});

beforeEach(async () => {
  credentialDirectory = await mkdtemp(join(tmpdir(), "factory-github-credentials-"));
  vi.stubEnv("FACTORY_UI_URL", origin);
  vi.stubEnv("FACTORY_UI_SESSION_SECRET", sessionSecret);
  vi.stubEnv("FACTORY_GITHUB_APP_ID", "123");
  vi.stubEnv("FACTORY_GITHUB_APP_PRIVATE_KEY", privateKey);
  vi.stubEnv("FACTORY_GITHUB_APP_CREDENTIALS_FILE", "");
  vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();

    return url.startsWith("https://api.github.com/")
      ? fetchMock(input, init)
      : request(input, init);
  });
  cookieJar.set(
    "factory-session",
    await new SignJWT({
      email: "any-operator@example.com",
      name: "Operator",
      emailVerified: true,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("product-factory-ui")
      .setAudience("product-factory-ui")
      .setSubject("ordinary-operator")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(sessionSecret)),
  );
  fetchMock.mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : input.toString();

    if (url === "https://api.github.com/app") {
      return Response.json({ id: 123, slug: "product-factory", name: "Factory" });
    }

    if (url === "https://api.github.com/orgs/example-org/installation") {
      return Response.json(installation);
    }

    if (url === "https://api.github.com/app/installations/42/access_tokens") {
      return Response.json({ token: "synthetic-installation-token" }, { status: 201 });
    }

    if (url === "https://api.github.com/installation/repositories?per_page=100&page=1") {
      return Response.json({ total_count: 1, repositories: [{ full_name: "example-org/client" }] });
    }

    throw new Error(`Unexpected provider request: ${url}`);
  });
});

afterEach(async () => {
  await rm(credentialDirectory, { recursive: true });
  cookieJar.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function call(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);

  headers.set("cookie", [...cookieJar].map(([key, value]) => `${key}=${value}`).join("; "));

  return request(origin + path, { ...init, headers, redirect: "manual" });
}

async function page() {
  const response = await call("/connections");

  expect(response.status).toBe(200);

  return response.text();
}

function start() {
  return call("/auth/github/start", { method: "POST", headers: { origin } });
}

async function begin() {
  const response = await start();

  expect(response.status).toBe(303);
  const redirect = new URL(response.headers.get("location") ?? "");

  expect(redirect.origin + redirect.pathname).toBe(
    "https://github.com/apps/product-factory/installations/new",
  );

  const flow = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("factory-github-flow="));

  expect(flow).toBeDefined();
  cookieJar.set(
    "factory-github-flow",
    flow?.split(";")[0]?.slice("factory-github-flow=".length) ?? "",
  );

  return redirect.searchParams.get("state") ?? "";
}

function callback(state: string, id = "42") {
  return call(`/auth/github/callback?installation_id=${id}&state=${encodeURIComponent(state)}`);
}

describe("shared GitHub connection", () => {
  // File provisioning must work at the real server boundary, must not leak PEM data, and
  // must fail closed on missing/malformed/public/linked files rather than using inline credentials.
  it("reads the shared mounted bundle without exposing it in responses", async () => {
    const path = join(credentialDirectory, "github-app.json");

    await writeFile(path, JSON.stringify({ appId: "123", privateKey }), { mode: 0o400 });
    vi.stubEnv("FACTORY_GITHUB_APP_CREDENTIALS_FILE", path);
    vi.stubEnv("FACTORY_GITHUB_APP_ID", "");
    vi.stubEnv("FACTORY_GITHUB_APP_PRIVATE_KEY", "");
    const html = await page();

    expect(html).toContain("Connected");
    expect(html).toContain("example-org/client");
    expect(html).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(html).not.toContain(path);
  });

  it.each(["missing", "malformed", "public", "symlink", "oversized"])(
    "refuses a %s mounted bundle without falling back to valid inline credentials",
    async (failure) => {
      const path = join(credentialDirectory, "github-app.json");

      const content =
        failure === "oversized"
          ? "x".repeat(131_073)
          : failure === "malformed"
            ? '{"appId":"123"}'
            : JSON.stringify({ appId: "123", privateKey });

      if (failure !== "missing") {
        await writeFile(path, content, { mode: 0o600 });
      }

      if (failure === "public") {
        await chmod(path, 0o644);
      }

      if (failure === "symlink") {
        const link = path + ".link";

        await symlink(path, link);
        vi.stubEnv("FACTORY_GITHUB_APP_CREDENTIALS_FILE", link);
      } else {
        vi.stubEnv("FACTORY_GITHUB_APP_CREDENTIALS_FILE", path);
      }

      expect(await page()).toContain("Unable to verify");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("verifies app authentication and exposes only public installation details", async () => {
    const html = await page();

    expect(html).toContain("Connected");
    expect(html).toContain("example-org/client");
    expect(html).toContain("Contents and pull request write permissions granted.");
    expect(html).toContain(
      "https://github.com/organizations/example-org/settings/installations/42",
    );
    expect(html).not.toContain("synthetic-installation-token");
    const auth = new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization") ?? "";

    const { payload } = await jwtVerify(auth.replace("Bearer ", ""), createPublicKey(publicKey), {
      algorithms: ["RS256"],
      issuer: "123",
    });

    expect(Number(payload.exp) - Number(payload.iat)).toBeLessThanOrEqual(660);
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe(
      JSON.stringify({ permissions: { metadata: "read" } }),
    );
  });

  it("does not contact GitHub until both credentials are configured", async () => {
    vi.stubEnv("FACTORY_GITHUB_APP_PRIVATE_KEY", "");
    expect(await page()).toContain("GitHub App setup required");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes not installed from provider failure without exposing error bodies", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 123, slug: "product-factory", name: "Factory" }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await page()).toContain("Not connected");
    fetchMock.mockResolvedValueOnce(new Response("sensitive provider response", { status: 403 }));
    const html = await page();

    expect(html).toContain("Unable to verify");
    expect(html).not.toContain("sensitive provider response");
  });

  it.each([
    { app_id: 999 },
    { account: { login: "another-org", type: "Organization" } },
    { target_type: "User" },
    { id: "42" },
  ])("rejects mismatched or malformed installation metadata: %j", async (override) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 123, slug: "product-factory", name: "Factory" }))
      .mockResolvedValueOnce(Response.json({ ...installation, ...override }));
    expect(await page()).toContain("Unable to verify");
  });

  it("reports suspension without minting credentials", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 123, slug: "product-factory", name: "Factory" }))
      .mockResolvedValueOnce(
        Response.json({ ...installation, suspended_at: "2026-01-01T00:00:00Z" }),
      );
    expect(await page()).toContain("Suspended");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows missing publication grants rather than claiming readiness", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 123, slug: "product-factory", name: "Factory" }))
      .mockResolvedValueOnce(Response.json({ ...installation, permissions: { contents: "read" } }));
    expect(await page()).toContain("Publication permissions missing");
  });

  it("loads all pages of repositories", async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({
      full_name: `example-org/repo-${index}`,
    }));

    fetchMock
      .mockResolvedValueOnce(Response.json({ id: 123, slug: "product-factory", name: "Factory" }))
      .mockResolvedValueOnce(Response.json(installation))
      .mockResolvedValueOnce(Response.json({ token: "synthetic-token" }))
      .mockResolvedValueOnce(Response.json({ total_count: 101, repositories: first }))
      .mockResolvedValueOnce(
        Response.json({ total_count: 101, repositories: [{ full_name: "example-org/last" }] }),
      );
    const html = await page();

    expect(html).toContain("example-org/repo-99");
    expect(html).toContain("example-org/last");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe("GitHub installation redirect boundary", () => {
  it("lets an ordinary operator initiate and complete verified organization setup", async () => {
    const state = await begin();
    const response = await callback(state);

    expect(response.headers.get("location")).toBe(origin + "/connections");
    expect(response.headers.get("set-cookie")).toContain("factory-github-flow=;");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("denies anonymous and cross-origin initiation", async () => {
    const crossOrigin = await call("/auth/github/start", {
      method: "POST",
      headers: { origin: "https://attacker.example" },
    });

    expect(crossOrigin.status).toBe(403);
    cookieJar.clear();
    expect((await start()).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "missing",
    "forged",
    "expired",
    "different-session",
    "different-installation",
    "anonymous",
  ])("rejects %s callback state and clears the flow cookie", async (failure) => {
    let state = await begin();

    fetchMock.mockClear();

    if (failure === "missing") {
      cookieJar.delete("factory-github-flow");
    }

    if (failure === "forged") {
      state = "forged";
    }

    if (failure === "expired") {
      const { payload } = await jwtVerify(
        cookieJar.get("factory-github-flow") ?? "",
        new TextEncoder().encode(sessionSecret),
      );

      cookieJar.set(
        "factory-github-flow",
        await new SignJWT(payload)
          .setProtectedHeader({ alg: "HS256" })
          .setExpirationTime(1)
          .sign(new TextEncoder().encode(sessionSecret)),
      );
    }

    if (failure === "different-session") {
      cookieJar.set(
        "factory-session",
        await new SignJWT({
          email: "other@example.com",
          name: "Other",
          emailVerified: true,
        })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer("product-factory-ui")
          .setAudience("product-factory-ui")
          .setSubject("other")
          .setExpirationTime("1h")
          .sign(new TextEncoder().encode(sessionSecret)),
      );
    }

    if (failure === "anonymous") {
      cookieJar.delete("factory-session");
    }

    const response = await callback(state, failure === "different-installation" ? "99" : "42");

    expect(response.headers.get("location")).toBe(origin + "/connections?github=failed");
    expect(response.headers.get("set-cookie")).toContain("factory-github-flow=;");
    expect(fetchMock).toHaveBeenCalledTimes(failure === "different-installation" ? 4 : 0);
  });
});
