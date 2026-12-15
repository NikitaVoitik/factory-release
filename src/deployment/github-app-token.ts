import { createPrivateKey, createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import * as v from "valibot";
import { githubOrganization } from "../organization-settings.ts";

// Mints a short-lived installation token, for the configured GitHub organization, for
// Factory's Git pushes and PRs.
// The host refresher runs this in a throwaway image-user container whose only mount is
// the read-only app bundle, so neither the coordinator nor agent shells see the key.
// Only the token and its expiry are written to stdout; errors print a fixed code.

const api = "https://api.github.com";

const publishing = ["contents", "pull_requests"] as const;

const bundleSchema = v.strictObject({
  appId: v.pipe(v.string(), v.regex(/^[1-9]\d{0,15}$/u)),
  privateKey: v.pipe(v.string(), v.minLength(1)),
});

const appSchema = v.object({ id: v.number() });

const installationSchema = v.object({
  id: v.number(),
  app_id: v.number(),
  account: v.object({ login: v.string() }),
  suspended_at: v.nullable(v.string()),
  permissions: v.record(v.string(), v.string()),
});

const tokenSchema = v.object({
  // Installation tokens are opaque and have grown (383 characters with "_", "." and "-" in
  // November 2026); check only the prefix, a safe alphabet and a sane length.
  token: v.pipe(v.string(), v.regex(/^ghs_[A-Za-z0-9_.-]{20,1020}$/u)),
  expires_at: v.pipe(v.string(), v.isoTimestamp()),
});

export class GitHubAppTokenError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface InstallationToken {
  readonly token: string;
  readonly expiresAt: string;
}

export interface TokenPermissions {
  metadata: "read";
  contents: "write";
  pull_requests: "write";
  workflows?: "write";
}

interface TokenRequest {
  readonly permissions: TokenPermissions;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function base64url(value: string | Buffer) {
  return Buffer.from(value).toString("base64url");
}

export function appJwt(appId: string, privateKey: string, now: number) {
  let key;

  try {
    key = createPrivateKey(privateKey);
  } catch {
    throw new GitHubAppTokenError("github-app-key");
  }

  if (key.asymmetricKeyType !== "rsa") {
    throw new GitHubAppTokenError("github-app-key");
  }

  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(JSON.stringify({ iss: appId, iat: now - 60, exp: now + 540 }));
  const signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(key);

  return `${header}.${claims}.${base64url(signature)}`;
}

async function request<Schema extends v.GenericSchema>(
  fetcher: Fetch,
  path: string,
  token: string,
  schema: Schema,
  code: string,
  body?: TokenRequest,
): Promise<v.InferOutput<Schema>> {
  let response: Response;

  const headers = new Headers({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "product-factory",
  });

  const init: RequestInit = { method: "GET", headers, signal: AbortSignal.timeout(15_000) };

  if (body !== undefined) {
    headers.set("content-type", "application/json");
    init.method = "POST";
    init.body = JSON.stringify(body);
  }

  try {
    response = await fetcher(`${api}${path}`, init);
  } catch {
    throw new GitHubAppTokenError("github-app-unreachable");
  }

  if (response.status === 404 && code === "github-app-installation") {
    throw new GitHubAppTokenError("github-app-not-installed");
  }

  if (!response.ok) {
    throw new GitHubAppTokenError(code);
  }

  const parsed = v.safeParse(schema, await response.json().catch(() => undefined));

  if (!parsed.success) {
    throw new GitHubAppTokenError(code);
  }

  return parsed.output;
}

export async function mintInstallationToken(
  bundleText: string,
  fetcher: Fetch = fetch,
  now = Math.floor(Date.now() / 1000),
): Promise<InstallationToken> {
  let bundle;

  try {
    bundle = v.parse(bundleSchema, JSON.parse(bundleText));
  } catch {
    throw new GitHubAppTokenError("github-app-bundle");
  }

  const jwt = appJwt(bundle.appId, bundle.privateKey, now);
  const app = await request(fetcher, "/app", jwt, appSchema, "github-app-identity");

  if (String(app.id) !== bundle.appId) {
    throw new GitHubAppTokenError("github-app-identity");
  }

  const organization = githubOrganization().toLowerCase();

  const installation = await request(
    fetcher,
    `/orgs/${organization}/installation`,
    jwt,
    installationSchema,
    "github-app-installation",
  );

  if (installation.app_id !== app.id || installation.account.login.toLowerCase() !== organization) {
    throw new GitHubAppTokenError("github-app-installation");
  }

  if (installation.suspended_at !== null) {
    throw new GitHubAppTokenError("github-app-suspended");
  }

  if (publishing.some((name) => installation.permissions[name] !== "write")) {
    throw new GitHubAppTokenError("github-app-permissions");
  }

  // Request only publication authority; workflows only when the installation grants it,
  // so agents can still push branches that touch .github/workflows.
  const permissions: TokenPermissions = {
    metadata: "read",
    contents: "write",
    pull_requests: "write",
  };

  if (installation.permissions.workflows === "write") {
    permissions.workflows = "write";
  }

  const minted = await request(
    fetcher,
    `/app/installations/${installation.id}/access_tokens`,
    jwt,
    tokenSchema,
    "github-app-token",
    { permissions },
  );

  return { token: minted.token, expiresAt: minted.expires_at };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const bundle = readFileSync("/run/secrets/factory-github-app.json", "utf8");
    const minted = await mintInstallationToken(bundle);

    process.stdout.write(`${JSON.stringify(minted)}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ error: error instanceof GitHubAppTokenError ? error.code : "github-app-token" })}\n`,
    );
    process.exitCode = 1;
  }
}
