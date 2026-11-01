import { createVerify, generateKeyPairSync } from "node:crypto";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { GitHubAppTokenError, appJwt, mintInstallationToken } from "./github-app-token.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const bundle = JSON.stringify({ appId: "1234567", privateKey: pem });

// The shape GitHub issues since November 2026: 383 characters with "_", "." and "-".
const token = `ghs_${"a".repeat(40)}_${"b".repeat(110)}.${"c".repeat(110)}-${"d".repeat(116)}`;

const now = 1_793_500_000;

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

interface Installation {
  readonly id: number;
  readonly app_id: number;
  readonly account: { readonly login: string };
  readonly suspended_at: string | null;
  readonly permissions: Readonly<Record<string, string>>;
}

function installation(overrides: Partial<Installation> = {}): Installation {
  return {
    id: 42,
    app_id: 1_234_567,
    account: { login: "example-org" },
    suspended_at: null,
    permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    ...overrides,
  };
}

type Route = readonly [status: number, body: object];

type Routes = Readonly<Record<string, Route>>;

function github(routes: Routes) {
  const calls: Call[] = [];

  const fetcher = (url: string, init: RequestInit) => {
    calls.push({ url, init });

    const [status, body] = routes[url.replace("https://api.github.com", "")] ?? [500, {}];

    return Promise.resolve(Response.json(body, { status }));
  };

  return { calls, fetcher };
}

const routes = (overrides: Routes = {}) =>
  ({
    "/app": [200, { id: 1_234_567 }],
    "/orgs/example-org/installation": [200, installation()],
    "/app/installations/42/access_tokens": [201, { token, expires_at: "2026-11-01T02:00:00Z" }],
    ...overrides,
  }) satisfies Routes;

async function failure(promise: Promise<object>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitHubAppTokenError) {
      return error.code;
    }

    throw error;
  }

  throw new Error("Expected a GitHub App token refusal");
}

const tokenRequestSchema = v.strictObject({
  permissions: v.record(v.string(), v.picklist(["read", "write"])),
});

function requestBody(call: Call) {
  return v.parse(tokenRequestSchema, JSON.parse(v.parse(v.string(), call.init.body)));
}

function unreachable() {
  return Promise.reject(new Error("socket detail"));
}

describe("GitHub App installation tokens", () => {
  it("signs a short-lived RS256 app JWT that GitHub can verify", () => {
    const [header, claims, signature] = appJwt("1234567", pem, now).split(".");

    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
      iss: "1234567",
      iat: now - 60,
      exp: now + 540,
    });
    expect(
      createVerify("RSA-SHA256")
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature, "base64url")),
    ).toBe(true);
  });

  it("mints a example-org token limited to publication permissions", async () => {
    const { calls, fetcher } = github(routes());

    await expect(mintInstallationToken(bundle, fetcher, now)).resolves.toEqual({
      token,
      expiresAt: "2026-11-01T02:00:00Z",
    });
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.github.com/app",
      "https://api.github.com/orgs/example-org/installation",
      "https://api.github.com/app/installations/42/access_tokens",
    ]);
    expect(calls[2].init.method).toBe("POST");
    expect(requestBody(calls[2])).toEqual({
      permissions: { metadata: "read", contents: "write", pull_requests: "write" },
    });
  });

  it("requests workflow write only when the installation grants it", async () => {
    const { calls, fetcher } = github(
      routes({
        "/orgs/example-org/installation": [
          200,
          installation({
            permissions: { contents: "write", pull_requests: "write", workflows: "write" },
          }),
        ],
      }),
    );

    await mintInstallationToken(bundle, fetcher, now);
    expect(requestBody(calls[2])).toEqual({
      permissions: {
        metadata: "read",
        contents: "write",
        pull_requests: "write",
        workflows: "write",
      },
    });
  });

  it.each([
    ["not JSON", "github-app-bundle"],
    [JSON.stringify({ appId: "1234567" }), "github-app-bundle"],
    [JSON.stringify({ appId: "0", privateKey: pem }), "github-app-bundle"],
    [JSON.stringify({ appId: "1234567", privateKey: pem, extra: 1 }), "github-app-bundle"],
    [
      JSON.stringify({ appId: "1234567", privateKey: "synthetic-not-a-real-key" }),
      "github-app-key",
    ],
  ])("refuses an invalid bundle before any network call", async (text, code) => {
    const { calls, fetcher } = github(routes());

    expect(await failure(mintInstallationToken(text, fetcher, now))).toBe(code);
    expect(calls).toHaveLength(0);
  });

  it("refuses a non-RSA key", async () => {
    const { privateKey: ec } = generateKeyPairSync("ec", { namedCurve: "P-256" });

    const text = JSON.stringify({
      appId: "1234567",
      privateKey: ec.export({ type: "pkcs8", format: "pem" }).toString(),
    });

    expect(await failure(mintInstallationToken(text, github(routes()).fetcher, now))).toBe(
      "github-app-key",
    );
  });

  it.each<[string, Routes, string]>([
    ["app identity mismatch", { "/app": [200, { id: 1 }] }, "github-app-identity"],
    ["rejected app JWT", { "/app": [401, {}] }, "github-app-identity"],
    ["not installed", { "/orgs/example-org/installation": [404, {}] }, "github-app-not-installed"],
    [
      "another app's installation",
      { "/orgs/example-org/installation": [200, installation({ app_id: 7 })] },
      "github-app-installation",
    ],
    [
      "another account",
      { "/orgs/example-org/installation": [200, installation({ account: { login: "other" } })] },
      "github-app-installation",
    ],
    [
      "suspended",
      {
        "/orgs/example-org/installation": [
          200,
          installation({ suspended_at: "2026-11-01T00:00:00Z" }),
        ],
      },
      "github-app-suspended",
    ],
    [
      "read-only contents",
      {
        "/orgs/example-org/installation": [
          200,
          installation({ permissions: { contents: "read", pull_requests: "write" } }),
        ],
      },
      "github-app-permissions",
    ],
    ["token refused", { "/app/installations/42/access_tokens": [422, {}] }, "github-app-token"],
    [
      "malformed token",
      {
        "/app/installations/42/access_tokens": [
          201,
          { token: "ghp_personal", expires_at: "2026-11-01T02:00:00Z" },
        ],
      },
      "github-app-token",
    ],
    [
      "a token that could break out of the YAML string",
      {
        "/app/installations/42/access_tokens": [
          201,
          { token: `ghs_${"a".repeat(30)}"\n`, expires_at: "2026-11-01T02:00:00Z" },
        ],
      },
      "github-app-token",
    ],
  ])("fails closed when %s", async (_name, overrides, code) => {
    expect(
      await failure(mintInstallationToken(bundle, github(routes(overrides)).fetcher, now)),
    ).toBe(code);
  });

  it("reports an unreachable API without provider details", async () => {
    expect(await failure(mintInstallationToken(bundle, unreachable, now))).toBe(
      "github-app-unreachable",
    );
  });
});
