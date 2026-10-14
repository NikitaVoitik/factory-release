import { mkdir, open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";
import type { DeploymentReceipt } from "../../tools/qa-deployments.ts";
import type { RuntimeSelection } from "../runtime-selection.ts";
import type { PullRequestReference } from "../tasks/task-input.ts";
import { type SoftwareRepositoryName } from "../tasks/repositories.ts";
import type { OutputCommandRunner } from "./command-runner.ts";
import type { DeploymentLookup } from "./qa-deployments.ts";
import type { QaAgentReport } from "./qa-report.ts";
import type { ResolvedRuntime } from "./runtime-policy.ts";

const MERGE = v.object({
  merged: v.literal(true),
  merge_commit_sha: v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/u)),
});

type Proof = {
  repository: SoftwareRepositoryName;
  pullRequest: string;
  requiredCommit: string | null;
  status: "verified" | "blocked";
  reason: string | null;
};

/** Provider snapshots and ancestry are owned by the runner, independent of the model verdict. */
export class QaDeploymentVerification {
  private readonly lookup: DeploymentLookup;
  private readonly commands: OutputCommandRunner;
  private readonly directory: string;
  private before: DeploymentReceipt[] = [];
  private proofs: Proof[] = [];
  private repositories: DeploymentReceipt["repository"][] = [];
  private paths: Partial<Record<SoftwareRepositoryName, string>> = {};
  constructor(lookup: DeploymentLookup, commands: OutputCommandRunner, directory: string) {
    this.lookup = lookup;
    this.commands = commands;
    this.directory = directory;
  }

  private async capture(): Promise<DeploymentReceipt[]> {
    return Promise.all(
      this.repositories.map(async (repository): Promise<DeploymentReceipt> => {
        try {
          return await this.lookup.lookup({ action: "get_active_deployment", repository });
        } catch {
          return {
            repository,
            observedAt: new Date().toISOString(),
            status: "unavailable",
            error: "helper_unavailable",
          };
        }
      }),
    );
  }

  async prepare(
    selection: RuntimeSelection,
    references: readonly PullRequestReference[],
    paths: Partial<Record<SoftwareRepositoryName, string>>,
    runtime: ResolvedRuntime,
  ): Promise<void> {
    this.paths = paths;
    const required = new Map<SoftwareRepositoryName, PullRequestReference>();

    for (const reference of references) {
      if (
        reference.repository === "client"
          ? selection.client === "staging"
          : selection.backend === "staging"
      ) {
        required.set(reference.repository, reference);
      }
    }

    this.repositories = [
      ...new Set<SoftwareRepositoryName>([
        ...(selection.client === "staging" ? ["client" as const] : []),
        ...(selection.backend === "staging" ? ["server" as const] : []),
        ...required.keys(),
      ]),
    ].filter(
      (repository): repository is DeploymentReceipt["repository"] =>
        repository === "client" ||
        repository === "server" ||
        repository === "parser" ||
        repository === "social-data-package",
    );
    this.before = await this.capture();
    this.proofs = await Promise.all(
      [...required.values()].map(async (reference): Promise<Proof> => {
        const proof: Proof = {
          repository: reference.repository,
          pullRequest: reference.url,
          requiredCommit: null,
          status: "blocked",
          reason: "deployment_source_unverified",
        };

        const receipt = this.before.find((r) => r.repository === reference.repository);
        const deployment = receipt?.active;
        const path = this.paths[reference.repository];

        if (receipt?.status !== "available" || !deployment?.commit || !path) {
          return proof;
        }

        const hostname =
          reference.repository === "client"
            ? new URL(runtime.web.url).hostname
            : reference.repository === "server"
              ? new URL(runtime.api.url).hostname
              : null;

        if (hostname && receipt.hostname !== hostname) {
          return { ...proof, reason: "deployment_hostname_mismatch" };
        }

        try {
          const url = new URL(reference.url);
          const number = url.pathname.split("/").at(-1);

          if (
            url.origin !== "https://github.com" ||
            !/^[1-9][0-9]*$/u.test(number ?? "") ||
            url.pathname !== `/example-org/${reference.repository}/pull/${number}`
          ) {
            return proof;
          }

          const output = await this.commands.read(
            "gh",
            [
              "api",
              `repos/example-org/${reference.repository}/pulls/${number}`,
              "--jq",
              "{merged,merge_commit_sha}",
            ],
            "",
          );

          const merged = v.parse(MERGE, JSON.parse(output ?? "null"));
          proof.requiredCommit = merged.merge_commit_sha;

          for (const [repository, commit] of [
            [`example-org/${reference.repository}`, merged.merge_commit_sha],
            [deployment.gitRepository, deployment.commit],
          ]) {
            // eslint-disable-next-line no-await-in-loop -- Fetch immutable commits before checking ancestry; cached refs are not proof.
            const fetched = await this.commands.read(
              "git",
              [
                "--no-replace-objects",
                "-C",
                path,
                "fetch",
                "--no-tags",
                `https://github.com/${repository}.git`,
                commit,
              ],
              "",
            );

            if (fetched === null) {
              return { ...proof, reason: "deployment_source_fetch_unavailable" };
            }
          }

          const shallow = await this.commands.read(
            "git",
            ["--no-replace-objects", "-C", path, "rev-parse", "--is-shallow-repository"],
            "",
          );

          if (shallow !== "false") {
            return { ...proof, reason: "deployment_source_history_incomplete" };
          }

          const included = await this.commands.run(
            "git",
            [
              "--no-replace-objects",
              "-C",
              path,
              "merge-base",
              "--is-ancestor",
              merged.merge_commit_sha,
              deployment.commit,
            ],
            "",
          );

          return {
            ...proof,
            status: included ? "verified" : "blocked",
            reason: included ? null : "merged_change_not_deployed",
          };
        } catch {
          return { ...proof, reason: "deployment_source_lookup_unavailable" };
        }
      }),
    );
  }

  instructions(): string {
    const verified = this.proofs.filter((proof) => proof.status === "verified");
    const blocked = this.proofs.filter((proof) => proof.status === "blocked");

    const describe = (proof: Proof) => {
      const active = this.before.find((r) => r.repository === proof.repository);

      return `${proof.repository}: ${active?.hostname ?? "staging"} serves ${active?.active?.commit ?? "an unknown commit"}, which includes ${proof.pullRequest} (merge commit ${proof.requiredCommit ?? "unknown"})`;
    };

    return [
      ...(verified.length
        ? [
            `Factory verified the staging deployment before this turn. ${verified.map(describe).join("; ")}.`,
            "Treat staging observations for these repositories as candidate results. Do not re-verify deployment provenance yourself.",
          ]
        : []),
      ...(blocked.length
        ? [
            `Factory could not verify that staging serves the candidate: ${blocked.map((p) => `${p.repository}: ${p.reason}`).join("; ")}. Candidate signoff will be blocked; record staging observations as baseline evidence.`,
          ]
        : []),
      "Optional deployment metadata: read-only tools deployments.get_active_deployment and deployments.list_recent_deployments can inspect configured staging targets, for example a pending newer deployment. Specify repository; recent lookup optionally accepts limit (1–20). A failed lookup does not block QA. No deploy/restart/env/log operations are exposed.",
      "Factory writes diagnostics/deployment-verification.json with its deployment snapshot and source checks; tool lookups are captured in diagnostics/deployment-lookups.jsonl. Do not edit these receipts or copy them into check evidence; deployment metadata does not substitute for required browser/HTTP behavior evidence.",
    ].join("\n");
  }

  async finish(report: QaAgentReport): Promise<QaAgentReport> {
    // The pre-QA check is the only deployment gate; no second snapshot is taken after QA.
    const diagnostics = join(this.directory, "diagnostics");
    await mkdir(diagnostics, { recursive: true, mode: 0o700 });
    const info = await lstat(diagnostics);

    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Invalid deployment evidence directory");
    }

    const handle = await open(
      join(diagnostics, "deployment-verification.json"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );

    try {
      await handle.writeFile(
        JSON.stringify(
          { recordedAt: new Date().toISOString(), before: this.before, checks: this.proofs },
          null,
          2,
        ) + "\n",
      );
      await handle.sync();
      await handle.chmod(0o400);
    } finally {
      await handle.close();
    }

    const blocked = this.proofs.filter((proof) => proof.status === "blocked");

    return blocked.length
      ? {
          ...report,
          outcome: "blocked",
          summary:
            "Candidate signoff blocked by deployment verification; QA observations are retained.",
          blockingReason: blocked.map((p) => `${p.repository}: ${p.reason}`).join("; "),
        }
      : report;
  }
}
