import * as v from "valibot";
import { Buffer } from "node:buffer";

const ID = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,160}$/u));

const HOST = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9.-]{0,252}$/u));

const REPO = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u));

const SHA = v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/u));

const TEXT = v.pipe(v.string(), v.maxLength(256));

export const DEPLOYMENT_REPOSITORIES = [
  "client",
  "server",
  "parser",
  "social-data-package",
  "signaling",
] as const;

const REPOSITORY = v.picklist(DEPLOYMENT_REPOSITORIES);

const TOKEN = v.pipe(v.string(), v.minLength(1), v.maxLength(4096), v.regex(/^[^\s]+$/u));

const TARGET = v.variant("provider", [
  v.strictObject({
    repository: REPOSITORY,
    provider: v.literal("vercel"),
    projectId: ID,
    teamId: v.optional(ID),
    hostname: HOST,
    gitRepository: REPO,
  }),
  v.strictObject({
    repository: REPOSITORY,
    provider: v.literal("render"),
    serviceId: ID,
    hostname: v.optional(HOST),
    gitRepository: REPO,
  }),
]);

export const DEPLOYMENT_CONFIGURATION_SCHEMA = v.pipe(
  v.strictObject({
    vercelToken: v.optional(TOKEN),
    renderToken: v.optional(TOKEN),
    targets: v.pipe(v.array(TARGET), v.maxLength(DEPLOYMENT_REPOSITORIES.length)),
  }),
  v.check((c) => new Set(c.targets.map((t) => t.repository)).size === c.targets.length),
  v.check((c) =>
    c.targets.every((t) =>
      t.provider === "vercel" ? Boolean(c.vercelToken) : Boolean(c.renderToken),
    ),
  ),
);

export const DEPLOYMENT_QUERY_SCHEMA = v.variant("action", [
  v.strictObject({ action: v.literal("get_active_deployment"), repository: REPOSITORY }),
  v.strictObject({
    action: v.literal("list_recent_deployments"),
    repository: REPOSITORY,
    limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(20)), 5),
  }),
]);

export const DEPLOYMENT_SCHEMA = v.strictObject({
  id: ID,
  status: TEXT,
  commit: v.nullable(SHA),
  branch: v.nullable(TEXT),
  gitRepository: REPO,
  url: v.nullable(v.pipe(v.string(), v.url())),
  createdAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
  readyAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
});

export const DEPLOYMENT_RECEIPT_SCHEMA = v.strictObject({
  repository: REPOSITORY,
  provider: v.optional(v.picklist(["vercel", "render"])),
  hostname: v.optional(HOST),
  observedAt: v.pipe(v.string(), v.isoTimestamp()),
  status: v.picklist(["available", "unavailable", "unconfigured"]),
  error: v.optional(v.pipe(v.string(), v.regex(/^[a-z0-9_]+$/u))),
  active: v.optional(DEPLOYMENT_SCHEMA),
  deployments: v.optional(v.array(DEPLOYMENT_SCHEMA)),
});

export type DeploymentReceipt = v.InferOutput<typeof DEPLOYMENT_RECEIPT_SCHEMA>;

export type DeploymentQuery = v.InferOutput<typeof DEPLOYMENT_QUERY_SCHEMA>;

type Target = v.InferOutput<typeof TARGET>;

type Configuration = v.InferOutput<typeof DEPLOYMENT_CONFIGURATION_SCHEMA>;

type Deployment = v.InferOutput<typeof DEPLOYMENT_SCHEMA>;

const VERCEL = v.object({
  id: v.optional(ID),
  uid: v.optional(ID),
  projectId: v.optional(ID),
  readyState: v.optional(TEXT),
  state: v.optional(TEXT),
  url: v.optional(HOST),
  createdAt: v.optional(v.number()),
  created: v.optional(v.number()),
  ready: v.optional(v.nullable(v.number())),
  gitSource: v.optional(
    v.nullable(
      v.object({
        type: TEXT,
        org: v.optional(TEXT),
        repo: v.optional(TEXT),
        sha: v.optional(SHA),
        ref: v.optional(v.nullable(TEXT)),
      }),
    ),
  ),
  meta: v.optional(
    v.object({
      githubCommitOrg: v.optional(TEXT),
      githubCommitRepo: v.optional(TEXT),
      githubCommitSha: v.optional(SHA),
      githubCommitRef: v.optional(TEXT),
    }),
  ),
});

const RENDER = v.object({
  id: ID,
  status: TEXT,
  commit: v.optional(v.nullable(v.object({ id: SHA }))),
  createdAt: v.optional(v.pipe(v.string(), v.isoTimestamp())),
  finishedAt: v.optional(v.nullable(v.pipe(v.string(), v.isoTimestamp()))),
});

class ProviderFailure extends Error {}

function ensure(condition: boolean, code: string): asserts condition {
  if (!condition) {
    throw new ProviderFailure(code);
  }
}

function date(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

/** Fixed GET-only provider paths. Only the root app helper receives this configuration. */
export class DeploymentCatalog {
  private readonly config: Configuration;
  private readonly request: typeof fetch;
  constructor(config: Configuration, request: typeof fetch = fetch) {
    this.config = v.parse(DEPLOYMENT_CONFIGURATION_SCHEMA, config);
    this.request = request;
  }

  private async get<Schema extends v.GenericSchema>(
    target: Target,
    pathname: string,
    schema: Schema,
    query = new URLSearchParams(),
  ): Promise<v.InferOutput<Schema>> {
    const url = new URL(
      pathname,
      target.provider === "vercel" ? "https://api.vercel.com" : "https://api.render.com",
    );

    if (target.provider === "vercel" && target.teamId) {
      query.set("teamId", target.teamId);
    }

    url.search = query.toString();
    const token = target.provider === "vercel" ? this.config.vercelToken : this.config.renderToken;

    const response = await this.request(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });

    ensure(response.status === 200, `provider_http_${response.status}`);
    ensure(
      !response.url || new URL(response.url).origin === url.origin,
      "provider_origin_mismatch",
    );
    ensure(response.body !== null, "provider_empty_response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;

    try {
      while (true) {
        // eslint-disable-next-line no-await-in-loop -- Bound provider output while consuming it.
        const result = await reader.read();

        if (result.done) {
          break;
        }

        length += result.value.byteLength;
        ensure(length <= 2 * 1024 * 1024, "provider_response_limit");
        chunks.push(result.value);
      }
    } finally {
      await reader.cancel();
    }

    return v.parse(schema, JSON.parse(Buffer.concat(chunks).toString("utf8")));
  }

  private vercel(
    value: v.InferOutput<typeof VERCEL>,
    target: Extract<Target, { provider: "vercel" }>,
  ): Deployment {
    ensure(value.projectId === target.projectId, "project_mismatch");
    const source = value.gitSource;
    ensure(
      !source || source.type === "github" || source.type === "github-limited",
      "unsupported_git_source",
    );
    const org = source?.org ?? value.meta?.githubCommitOrg;
    const repo = source?.repo ?? value.meta?.githubCommitRepo;
    ensure(`${org}/${repo}` === target.gitRepository, "repository_mismatch");

    return v.parse(DEPLOYMENT_SCHEMA, {
      id: value.id ?? value.uid,
      status: value.readyState ?? value.state,
      commit: source?.sha ?? value.meta?.githubCommitSha ?? null,
      branch: source?.ref ?? value.meta?.githubCommitRef ?? null,
      gitRepository: target.gitRepository,
      url: value.url ? `https://${value.url}` : null,
      createdAt: date(value.createdAt ?? value.created),
      readyAt: date(value.ready),
    });
  }

  private async vercelActive(target: Extract<Target, { provider: "vercel" }>): Promise<Deployment> {
    const alias = await this.get(
      target,
      `/v4/aliases/${target.hostname}`,
      v.object({
        alias: HOST,
        projectId: ID,
        deploymentId: ID,
        redirect: v.optional(v.nullable(v.string())),
      }),
    );

    ensure(alias.alias === target.hostname && !alias.redirect, "alias_mismatch");
    ensure(alias.projectId === target.projectId, "project_mismatch");

    const deployment = await this.get(
      target,
      `/v13/deployments/${alias.deploymentId}`,
      VERCEL,
      new URLSearchParams({ withGitRepoInfo: "true" }),
    );

    ensure(
      deployment.id === alias.deploymentId &&
        deployment.projectId === target.projectId &&
        deployment.readyState === "READY",
      "deployment_unavailable",
    );

    return this.vercel(deployment, target);
  }

  private async renderService(
    target: Extract<Target, { provider: "render" }>,
  ): Promise<string | null> {
    const service = await this.get(
      target,
      `/v1/services/${target.serviceId}`,
      v.object({
        id: ID,
        repo: v.pipe(v.string(), v.url()),
        branch: TEXT,
        suspended: v.literal("not_suspended"),
        serviceDetails: v.object({ url: v.optional(v.pipe(v.string(), v.url())) }),
      }),
    );

    ensure(service.id === target.serviceId, "service_mismatch");
    ensure(
      service.repo.replace(/\.git$/u, "") === `https://github.com/${target.gitRepository}`,
      "repository_mismatch",
    );

    if (
      target.hostname &&
      (!service.serviceDetails.url ||
        new URL(service.serviceDetails.url).hostname !== target.hostname)
    ) {
      const schema = v.array(
        v.object({
          customDomain: v.object({
            name: HOST,
            verificationStatus: v.picklist(["verified", "unverified"]),
          }),
          cursor: v.optional(TEXT),
        }),
      );

      let cursor: string | undefined;
      let matched = false;
      const used = new Set<string>();

      for (let page = 0; page < 5; page++) {
        const query = new URLSearchParams({ limit: "100" });

        if (cursor) {
          query.set("cursor", cursor);
        }

        // eslint-disable-next-line no-await-in-loop -- Follow a bounded provider-owned cursor, never a URL.
        const domains = await this.get(
          target,
          `/v1/services/${target.serviceId}/custom-domains`,
          schema,
          query,
        );

        matched = domains.some(
          (d) =>
            d.customDomain.name === target.hostname &&
            d.customDomain.verificationStatus === "verified",
        );

        if (matched || domains.length < 100) {
          break;
        }

        cursor = domains.at(-1)?.cursor;
        ensure(Boolean(cursor) && !used.has(cursor ?? ""), "provider_pagination_invalid");
        used.add(cursor ?? "");
      }

      ensure(matched, "hostname_mismatch");
    }

    return service.branch;
  }

  private render(
    value: v.InferOutput<typeof RENDER>,
    target: Extract<Target, { provider: "render" }>,
    branch: string | null,
  ): Deployment {
    return {
      id: value.id,
      status: value.status,
      commit: value.commit?.id ?? null,
      branch,
      gitRepository: target.gitRepository,
      url: target.hostname ? `https://${target.hostname}` : null,
      createdAt: value.createdAt ?? null,
      readyAt: value.finishedAt ?? null,
    };
  }

  // eslint-disable-next-line anti-slop/no-unknown-parameters -- Root socket input is untrusted; parse the exact operation before any request.
  async lookup(input: unknown): Promise<DeploymentReceipt> {
    const query = v.parse(DEPLOYMENT_QUERY_SCHEMA, input);
    const target = this.config.targets.find((t) => t.repository === query.repository);
    const base = { repository: query.repository, observedAt: new Date().toISOString() };

    if (!target) {
      return { ...base, status: "unconfigured" };
    }

    const identity = {
      ...base,
      provider: target.provider,
      hostname: target.hostname,
    };

    try {
      let active: Deployment;
      let deployments: Deployment[] | undefined;

      if (target.provider === "vercel") {
        active = await this.vercelActive(target);

        if (query.action === "list_recent_deployments") {
          const list = await this.get(
            target,
            "/v7/deployments",
            v.object({ deployments: v.array(VERCEL) }),
            new URLSearchParams({ projectId: target.projectId, limit: String(query.limit) }),
          );

          ensure(list.deployments.length <= query.limit, "provider_response_limit");
          deployments = list.deployments.map((d) => this.vercel(d, target));
        }
      } else {
        const branch = await this.renderService(target);
        const schema = v.array(v.object({ deploy: RENDER }));

        const live = await this.get(
          target,
          `/v1/services/${target.serviceId}/deploys`,
          schema,
          new URLSearchParams({ status: "live", limit: "2" }),
        );

        ensure(live.length === 1 && live[0]?.deploy.status === "live", "live_deployment_ambiguous");
        active = this.render(live[0].deploy, target, branch);

        if (query.action === "list_recent_deployments") {
          const list = await this.get(
            target,
            `/v1/services/${target.serviceId}/deploys`,
            schema,
            new URLSearchParams({ limit: String(query.limit) }),
          );

          ensure(list.length <= query.limit, "provider_response_limit");
          deployments = list.map((d) => this.render(d.deploy, target, branch));
        }
      }

      const receipt = deployments
        ? { ...identity, status: "available" as const, active, deployments }
        : { ...identity, status: "available" as const, active };

      const serialized = JSON.stringify(receipt);
      ensure(
        ![this.config.vercelToken, this.config.renderToken].some(
          (token) => token && serialized.includes(token),
        ),
        "private_value_in_metadata",
      );

      return v.parse(DEPLOYMENT_RECEIPT_SCHEMA, receipt);
    } catch (error) {
      return {
        ...identity,
        status: "unavailable",
        error: error instanceof ProviderFailure ? error.message : "provider_unavailable",
      };
    }
  }
}
