import { mkdtemp, writeFile, rm, readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { DEPLOYMENT_RECEIPT_SCHEMA } from "../../tools/qa-deployments.ts";
import * as v from "valibot";
import { SpawnCommandRunner } from "./command-runner.ts";
import { QaDeploymentVerification } from "./qa-deployment-verification.ts";
import type { QaAgentReport } from "./qa-report.ts";

const exec = promisify(execFile);

const verdict: QaAgentReport = {
  outcome: "passed",
  summary: "Browser passed",
  blockingReason: null,
  repositories: [],
  checks: [
    {
      checkId: "ui",
      name: "Candidate UI",
      method: "browser",
      expected: "Works",
      observed: "Works",
      status: "passed",
      evidence: [],
      startedAt: "2026-10-12T10:00:00Z",
      completedAt: "2026-10-12T10:00:01Z",
    },
  ],
};

// Independent contracts: match the actual runtime hostname; resolve the last PR
// per affected repo; ancestry accepts newer/mirror trigger commits, not older
// source; unavailable auth/source cannot produce signoff. Deployments are
// checked once before QA, and the agent is told the result.
// Actual Git graphs protect inclusion; the provider transport has its own tests.
test.each([
  "newer",
  "old",
  "unconfigured",
  "unrelated-backend",
  "wrong-host",
  "github-unavailable",
  "not-merged",
  "fetch-unavailable",
  "baseline",
])("automatic deployment proof handles %s and retains its evidence", async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), "qa-deployment-proof-"));
  const canonical = join(root, "canonical");
  const mirror = join(root, "mirror");
  const workspace = join(root, "workspace");
  await mkdir(canonical);

  const git = async (cwd: string, ...args: string[]) =>
    (await exec("git", ["-C", cwd, ...args])).stdout.trim();

  try {
    await git(canonical, "init", "-b", "staging");
    await git(canonical, "config", "user.name", "Factory fixture");
    await git(canonical, "config", "user.email", "qa@example.com");
    await writeFile(join(canonical, "candidate.txt"), "old");
    await git(canonical, "add", ".");
    await git(canonical, "commit", "-m", "baseline");
    const old = await git(canonical, "rev-parse", "HEAD");
    await writeFile(join(canonical, "candidate.txt"), "fixed");
    await git(canonical, "commit", "-am", "merged fix");
    const required = await git(canonical, "rev-parse", "HEAD");
    await exec("git", ["clone", canonical, mirror]);
    await git(mirror, "config", "user.name", "Factory fixture");
    await git(mirror, "config", "user.email", "qa@example.com");
    await git(mirror, "commit", "--allow-empty", "-m", "Trigger deployment");
    const deployed = await git(mirror, "rev-parse", "HEAD");
    await exec("git", ["clone", canonical, workspace]);
    const queries: string[] = [];
    const commands = new SpawnCommandRunner();

    const provider = {
      async lookup(query: { repository: string }) {
        if (query.repository === "server" || ["unconfigured", "baseline"].includes(scenario)) {
          return v.parse(DEPLOYMENT_RECEIPT_SCHEMA, {
            repository: query.repository,
            observedAt: new Date().toISOString(),
            status: "unconfigured",
          });
        }

        return v.parse(DEPLOYMENT_RECEIPT_SCHEMA, {
          repository: "client",
          provider: "vercel",
          hostname: scenario === "wrong-host" ? "other.example.com" : "staging.example.com",
          observedAt: new Date().toISOString(),
          status: "available",
          active: {
            id: "dpl_before",
            status: "READY",
            commit: scenario === "old" ? old : deployed,
            gitRepository: "example-deploy-org/example-org-client",
            branch: "staging",
            url: "https://staging.example.com",
            createdAt: null,
            readyAt: null,
          },
        });
      },
    };

    const runner = {
      async read(executable: string, args: readonly string[], input: string) {
        if (executable === "gh") {
          queries.push(args.join(" "));

          return scenario === "github-unavailable"
            ? null
            : JSON.stringify({
                merged: scenario !== "not-merged",
                merge_commit_sha: scenario === "not-merged" ? null : required,
              });
        }

        if (scenario === "fetch-unavailable" && args.includes("fetch")) {
          return null;
        }

        const mapped = args.map((arg) =>
          arg === "https://github.com/example-deploy-org/example-org-client.git"
            ? mirror
            : arg === "https://github.com/example-org/client.git"
              ? canonical
              : arg,
        );

        return commands.read(executable, mapped, input);
      },
      async run(executable: string, args: readonly string[], input: string) {
        return commands.run(executable, args, input);
      },
    };

    const verification = new QaDeploymentVerification(provider, runner, root);
    await verification.prepare(
      { client: "staging", backend: "staging" },
      scenario === "baseline"
        ? []
        : [
            {
              repository: "client",
              url: "https://github.com/example-org/client/pull/1",
              branch: "old-history",
            },
            {
              repository: "client",
              url: "https://github.com/example-org/client/pull/42",
              branch: "fix",
            },
          ],
      { client: workspace },
      {
        web: { url: "https://staging.example.com" },
        api: { url: "https://api.staging.example.com" },
      },
    );
    const instructions = verification.instructions();
    const verified = ["newer", "unrelated-backend"].includes(scenario);
    expect(instructions.includes("Factory verified the staging deployment")).toBe(verified);
    expect(instructions.includes("Do not re-verify deployment provenance")).toBe(verified);
    expect(instructions.includes("could not verify")).toBe(
      !["newer", "unrelated-backend", "baseline"].includes(scenario),
    );
    expect(instructions.includes(deployed)).toBe(verified);
    expect(instructions.includes(required)).toBe(verified);

    const result = await verification.finish(verdict);
    expect(result.outcome).toBe(
      ["newer", "unrelated-backend", "baseline"].includes(scenario) ? "passed" : "blocked",
    );
    expect(queries).toHaveLength(
      ["unconfigured", "wrong-host", "baseline"].includes(scenario) ? 0 : 1,
    );
    expect(queries.every((query) => query.includes("pulls/42"))).toBe(true);
    const proof = await readFile(join(root, "diagnostics/deployment-verification.json"), "utf8");
    expect(proof).toContain("client");
    expect(proof).toContain("before");
    expect(proof).not.toContain('"after"');
    expect(proof.includes(required)).toBe(
      ["newer", "old", "unrelated-backend", "fetch-unavailable"].includes(scenario),
    );
    expect(proof.includes(deployed)).toBe(!["old", "unconfigured", "baseline"].includes(scenario));
    expect(result.checks).toEqual(verdict.checks);

    const proofDirectory = resolve("test-results/deployment-tools");
    await mkdir(proofDirectory, { recursive: true });
    await writeFile(join(proofDirectory, `source-${scenario}.json`), proof);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
