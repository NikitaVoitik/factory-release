import { expect, test } from "vitest";
import * as v from "valibot";
import { DeploymentCatalog, DEPLOYMENT_CONFIGURATION_SCHEMA } from "../../tools/qa-deployments.ts";

// Failure inventory at the provider boundary: newest is not active; wrong project,
// domain, repo or service is attributed; raw private fields leak; caller selects
// arbitrary URLs/verbs; invalid/redirecting/auth/oversized responses become proof;
// pagination or multiple live deployments are mistaken for one current version.
const SHA = "a".repeat(40);

const KEY = "private-provider-token-do-not-publish";

const PRIVATE = "private-provider-response-do-not-publish";

const configuration = {
  vercelToken: KEY,
  renderToken: KEY,
  targets: [
    {
      repository: "client",
      provider: "vercel",
      projectId: "prj_front",
      teamId: "team_product",
      hostname: "staging.example.com",
      gitRepository: "example-deploy-org/example-org-client",
    },
    {
      repository: "server",
      provider: "render",
      serviceId: "srv_backend",
      hostname: "api.staging.example.com",
      gitRepository: "example-org/server",
    },
  ],
};

function fixture(failure = "") {
  const seen: { url: string; method: string; authorization: string | null }[] = [];

  const request: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    seen.push({
      url: url.toString(),
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
    });

    if (failure === "auth") {
      return new Response(PRIVATE + KEY, { status: 401 });
    }

    if (failure === "redirect") {
      return new Response(null, { status: 302, headers: { location: "https://attacker.example" } });
    }

    if (failure === "oversized") {
      return new Response("x".repeat(2 * 1024 * 1024 + 1));
    }

    if (failure === "invalid") {
      return new Response("not json " + PRIVATE);
    }

    if (url.pathname.startsWith("/v4/aliases/")) {
      return Response.json({
        alias: failure === "domain" ? "other.example.com" : "staging.example.com",
        projectId: failure === "project" ? "prj_other" : "prj_front",
        deploymentId: "dpl_active",
        env: PRIVATE,
      });
    }

    if (url.pathname.startsWith("/v13/deployments/")) {
      return Response.json({
        id: "dpl_active",
        projectId: "prj_front",
        readyState: "READY",
        url: "front-active.vercel.app",
        createdAt: 1780000000000,
        ready: 1780000060000,
        gitSource: {
          type: "github",
          org: failure === "missing-source-repo" ? undefined : "example-deploy-org",
          repo:
            failure === "missing-source-repo"
              ? undefined
              : failure === "repo"
                ? "other"
                : "example-org-client",
          sha: SHA,
          ref: "staging",
        },
        env: { TOKEN: PRIVATE },
      });
    }

    if (url.pathname === "/v7/deployments") {
      return Response.json({
        deployments: [
          {
            uid: "dpl_new_preview",
            projectId: failure === "recent-project" ? "prj_other" : "prj_front",
            state: "READY",
            url: "preview.vercel.app",
            created: 1780000100000,
            meta: {
              githubCommitOrg: "example-deploy-org",
              githubCommitRepo: "example-org-client",
              githubCommitSha: "b".repeat(40),
              githubCommitRef: "feature/new",
              secret: PRIVATE,
            },
          },
        ],
      });
    }

    if (url.pathname === "/v1/services/srv_backend") {
      return Response.json({
        id: "srv_backend",
        repo: "https://github.com/example-org/server",
        branch: "staging",
        suspended: "not_suspended",
        serviceDetails: {
          url: "https://backend.onrender.com",
          envSpecificDetails: { envVars: [{ value: PRIVATE }] },
        },
      });
    }

    if (url.pathname.endsWith("/custom-domains")) {
      return Response.json([
        {
          customDomain: {
            name: failure === "domain" ? "other.example.com" : "api.staging.example.com",
            verificationStatus: "verified",
          },
          cursor: "domain-end",
        },
      ]);
    }

    if (url.pathname.endsWith("/deploys")) {
      const live = {
        id: "dep_live",
        status: "live",
        commit: { id: SHA, message: PRIVATE },
        createdAt: "2026-10-12T10:00:00Z",
        finishedAt: "2026-10-12T10:01:00Z",
        env: PRIVATE,
      };

      return Response.json(
        url.searchParams.get("status") === "live"
          ? failure === "multiple-live"
            ? [{ deploy: live }, { deploy: { ...live, id: "dep_other" } }]
            : [{ deploy: live }]
          : [
              {
                deploy: {
                  ...live,
                  id: "dep_failed_newer",
                  status: "build_failed",
                  commit: { id: "b".repeat(40) },
                },
              },
              { deploy: live },
            ],
      );
    }

    throw new Error("Unexpected provider URL");
  };

  return {
    seen,
    catalog: new DeploymentCatalog(
      v.parse(DEPLOYMENT_CONFIGURATION_SCHEMA, configuration),
      request,
    ),
  };
}

test("Vercel current deployment follows the exact hostname alias, not the latest ready preview", async () => {
  const f = fixture();
  const active = await f.catalog.lookup({ action: "get_active_deployment", repository: "client" });

  const recent = await f.catalog.lookup({
    action: "list_recent_deployments",
    repository: "client",
    limit: 5,
  });

  expect(active.status).toBe("available");
  expect(active.active?.id).toBe("dpl_active");
  expect(active.active?.commit).toBe(SHA);
  expect(recent.deployments?.[0]?.id).toBe("dpl_new_preview");
  expect(recent.active?.id).toBe("dpl_active");
  expect(
    f.seen.every(
      (r) =>
        r.method === "GET" &&
        r.authorization === `Bearer ${KEY}` &&
        new URL(r.url).hostname === "api.vercel.com",
    ),
  ).toBe(true);
  expect(f.seen.some((r) => new URL(r.url).searchParams.get("withGitRepoInfo") === "true")).toBe(
    true,
  );
  expect(JSON.stringify([active, recent])).not.toContain(PRIVATE);
  expect(JSON.stringify([active, recent])).not.toContain(KEY);
});

test("Render current deployment is live even when the most recent deployment failed", async () => {
  const f = fixture();
  const active = await f.catalog.lookup({ action: "get_active_deployment", repository: "server" });

  const recent = await f.catalog.lookup({
    action: "list_recent_deployments",
    repository: "server",
    limit: 5,
  });

  expect(active.active?.id).toBe("dep_live");
  expect(active.active?.commit).toBe(SHA);
  expect(recent.deployments?.map((d) => [d.id, d.status])).toEqual([
    ["dep_failed_newer", "build_failed"],
    ["dep_live", "live"],
  ]);
  expect(f.seen.some((r) => new URL(r.url).searchParams.get("status") === "live")).toBe(true);
  expect(
    f.seen.every((r) => r.method === "GET" && new URL(r.url).hostname === "api.render.com"),
  ).toBe(true);
  expect(JSON.stringify([active, recent])).not.toContain(PRIVATE);
  expect(JSON.stringify([active, recent])).not.toContain(KEY);
});

test.each([
  "auth",
  "redirect",
  "oversized",
  "invalid",
  "domain",
  "project",
  "repo",
  "missing-source-repo",
])("Vercel %s cannot produce active-deployment proof or leak a provider body", async (failure) => {
  const f = fixture(failure);

  const result = await f.catalog.lookup({
    action: "get_active_deployment",
    repository: "client",
  });

  expect(result.status).toBe("unavailable");
  expect(result.active).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
  expect(JSON.stringify(result)).not.toContain(KEY);
});

test.each(["auth", "redirect", "oversized", "invalid", "domain", "multiple-live"])(
  "Render %s cannot become current-deployment proof",
  async (failure) => {
    const result = await fixture(failure).catalog.lookup({
      action: "get_active_deployment",
      repository: "server",
    });

    expect(result.status).toBe("unavailable");
    expect(result.active).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  },
);

test("invalid tool operations and missing targets never call a provider", async () => {
  const f = fixture();
  expect(
    (await f.catalog.lookup({ action: "get_active_deployment", repository: "parser" })).status,
  ).toBe("unconfigured");
  await expect(
    f.catalog.lookup({
      action: "get_active_deployment",
      repository: "client",
      url: "https://attacker.example",
    }),
  ).rejects.toThrow(/Invalid/u);
  await expect(f.catalog.lookup({ action: "deploy", repository: "client" })).rejects.toThrow(
    /Invalid/u,
  );
  await expect(
    f.catalog.lookup({ action: "list_recent_deployments", repository: "client", limit: 100 }),
  ).rejects.toThrow(/Invalid/u);
  expect(f.seen).toHaveLength(0);
});

// Project filtering is not proof when a malformed provider response mixes projects.
test("Vercel recent history refuses records from another project", async () => {
  const f = fixture("recent-project");

  const receipt = await f.catalog.lookup({
    action: "list_recent_deployments",
    repository: "client",
    limit: 5,
  });

  expect(receipt.status).toBe("unavailable");
  expect(receipt.deployments).toBeUndefined();
});
