import "server-only";
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { jwtVerify, SignJWT } from "jose";
import * as v from "valibot";
import { sessionKey } from "./auth";
import { githubOrganization } from "./organization";

const api = "https://api.github.com";

export const GITHUB_FLOW_COOKIE = "factory-github-flow";

interface AppDetails {
  name: string;
  installUrl: string;
}

interface InstallationDetails extends AppDetails {
  installationId: number;
  manageUrl: string;
}

export type GitHubConnection =
  | { status: "unconfigured" | "unavailable" }
  | (AppDetails & { status: "not-installed" })
  | (InstallationDetails & { status: "suspended" })
  | (InstallationDetails & {
      status: "connected";
      repositories: string[];
      repositorySelection: "all" | "selected";
      canPublish: boolean;
    });

const positiveId = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(Number.MAX_SAFE_INTEGER),
);

const appSchema = v.object({
  id: positiveId,
  slug: v.pipe(v.string(), v.regex(/^[a-z0-9-]+$/u)),
  name: v.string(),
});

const installationSchema = v.object({
  id: positiveId,
  app_id: positiveId,
  account: v.object({ login: v.string(), type: v.literal("Organization") }),
  target_type: v.literal("Organization"),
  suspended_at: v.nullable(v.string()),
  repository_selection: v.picklist(["all", "selected"]),
  permissions: v.record(v.string(), v.string()),
});

const repositoryPageSchema = v.object({
  total_count: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000)),
  repositories: v.array(
    v.object({
      full_name: v.pipe(
        v.string(),
        v.regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u),
        v.check((name) => name.toLowerCase().startsWith(`${githubOrganization().toLowerCase()}/`)),
      ),
    }),
  ),
});

interface InspectionTokenRequest {
  permissions: { metadata: "read" };
}

async function githubRequest(path: string, token: string, body?: InspectionTokenRequest) {
  const headers = new Headers({
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
  });

  const options: RequestInit = {
    method: body ? "POST" : "GET",
    headers,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  };

  if (body) {
    headers.set("content-type", "application/json");
    options.body = JSON.stringify(body);
  }

  return fetch(api + path, options);
}

async function githubJson<Schema extends v.GenericSchema>(response: Response, schema: Schema) {
  if (!response.ok) {
    throw new Error("GitHub request failed");
  }

  return v.parse(schema, await response.json());
}

async function repositoryNames(token: string, page = 1, expectedTotal?: number): Promise<string[]> {
  const result = await githubJson(
    await githubRequest(`/installation/repositories?per_page=100&page=${page}`, token),
    repositoryPageSchema,
  );

  const total = expectedTotal ?? result.total_count;
  const names = result.repositories.map((repository) => repository.full_name);
  const observed = (page - 1) * 100 + names.length;

  if (total !== result.total_count || observed > total) {
    throw new Error("GitHub repository access changed during inspection");
  }

  if (observed === total) {
    return names;
  }

  if (names.length !== 100 || page >= 100) {
    throw new Error("Incomplete GitHub repository access");
  }

  return names.concat(await repositoryNames(token, page + 1, total));
}

/** GitHub is the source of truth: no per-user connections or local installation database. */
export async function loadGitHubConnection(): Promise<GitHubConnection> {
  try {
    const credentials = await appCredentials();

    if (!credentials) {
      return { status: "unconfigured" };
    }

    const { appId, privateKey } = credentials;

    if (!/^[1-9]\d*$/u.test(appId)) {
      throw new Error("Invalid GitHub App ID");
    }

    const key = createPrivateKey(privateKey);
    const now = Math.floor(Date.now() / 1000);

    const appToken = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(appId)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 540)
      .sign(key);

    const app = await githubJson(await githubRequest("/app", appToken), appSchema);

    if (String(app.id) !== appId) {
      throw new Error("GitHub App identity mismatch");
    }

    const details = {
      name: app.name,
      installUrl: `https://github.com/apps/${app.slug}/installations/new`,
    };

    const response = await githubRequest(`/orgs/${githubOrganization()}/installation`, appToken);

    if (response.status === 404) {
      return { status: "not-installed", ...details };
    }

    const installation = await githubJson(response, installationSchema);

    if (
      installation.app_id !== app.id ||
      installation.account.login.toLowerCase() !== githubOrganization().toLowerCase()
    ) {
      throw new Error("GitHub installation identity mismatch");
    }

    const installed = {
      ...details,
      installationId: installation.id,
      manageUrl: `https://github.com/organizations/${githubOrganization()}/settings/installations/${installation.id}`,
    };

    if (installation.suspended_at) {
      return { status: "suspended", ...installed };
    }

    // Inspection never needs publication authority. Tokens remain server-side and expire at GitHub.
    const { token } = await githubJson(
      await githubRequest(`/app/installations/${installation.id}/access_tokens`, appToken, {
        permissions: { metadata: "read" },
      }),
      v.object({ token: v.pipe(v.string(), v.minLength(1)) }),
    );

    const repositories = await repositoryNames(token);

    if (new Set(repositories).size !== repositories.length) {
      throw new Error("Incomplete GitHub repository access");
    }

    return {
      status: "connected",
      ...installed,
      repositories: repositories.toSorted(),
      repositorySelection: installation.repository_selection,
      canPublish:
        installation.permissions.contents === "write" &&
        installation.permissions.pull_requests === "write",
    };
  } catch {
    // Never return provider response bodies, tokens, or signing errors to the browser.
    return { status: "unavailable" };
  }
}

async function appCredentials() {
  const path = process.env.FACTORY_GITHUB_APP_CREDENTIALS_FILE;

  if (path) {
    if (!isAbsolute(path)) {
      throw new Error("GitHub App credential path must be absolute");
    }

    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
      const info = await file.stat();

      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 ||
        info.size === 0 ||
        info.size > 131_072
      ) {
        throw new Error("GitHub App credential file is not private");
      }

      const bytes = Buffer.alloc(131_073);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);

      if (bytesRead > 131_072) {
        throw new Error("GitHub App credential file is oversized");
      }

      return v.parse(
        v.strictObject({
          appId: v.string(),
          privateKey: v.string(),
        }),
        JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")),
      );
    } finally {
      await file.close();
    }
  }

  const appId = process.env.FACTORY_GITHUB_APP_ID;
  const privateKey = process.env.FACTORY_GITHUB_APP_PRIVATE_KEY;

  return appId && privateKey ? { appId, privateKey } : null;
}

function sessionDigest(session: string) {
  return createHash("sha256").update(session).digest("hex");
}

export async function createGitHubFlow(session: string) {
  const state = randomUUID();

  const token = await new SignJWT({ state, session: sessionDigest(session) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("product-factory-ui")
    .setAudience("factory-github-install")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(sessionKey());

  return { state, token };
}

export async function verifyGitHubFlow(token: string, state: string, session: string) {
  const { payload } = await jwtVerify(token, sessionKey(), {
    issuer: "product-factory-ui",
    audience: "factory-github-install",
    algorithms: ["HS256"],
  });

  if (payload.state !== state || payload.session !== sessionDigest(session)) {
    throw new Error("GitHub installation state mismatch");
  }
}
