import * as v from "valibot";
import { SpawnCommandRunner, type OutputCommandRunner } from "../worker/command-runner.ts";
import { LocalAgentCommand } from "../worker/local-agent-command.ts";

const PULL_REQUEST_SCHEMA = v.object({
  headRefName: v.pipe(v.string(), v.regex(/\S/u, "GitHub pull request branch must not be empty")),
});

export interface PullRequestBranchSource {
  branchFor(pullRequestUrl: string): Promise<string>;
}

export type PullRequestState = "open" | "merged" | "closed";

export interface PullRequestMergeSource {
  /** "closed" means closed without merging. */
  stateOf(pullRequestUrl: string): Promise<PullRequestState>;
}

const MERGE_SCHEMA = v.pipe(
  v.object({
    state: v.picklist(["OPEN", "CLOSED", "MERGED"]),
    mergedAt: v.nullable(
      v.pipe(
        v.string(),
        v.check((value) => Number.isFinite(Date.parse(value))),
      ),
    ),
  }),
  v.check((value) => (value.state === "MERGED") === (value.mergedAt !== null)),
);

export class GhPullRequestBranchSource implements PullRequestBranchSource, PullRequestMergeSource {
  private readonly commandRunner: OutputCommandRunner | undefined;

  constructor(commandRunner?: OutputCommandRunner) {
    this.commandRunner = commandRunner;
  }

  async branchFor(pullRequestUrl: string): Promise<string> {
    const output = await (this.commandRunner ?? new SpawnCommandRunner()).read(
      "gh",
      ["pr", "view", pullRequestUrl, "--json", "headRefName"],
      "",
    );

    if (output === null) {
      throw new Error(`GitHub pull request could not be resolved: ${pullRequestUrl}`);
    }

    return v.parse(v.pipe(v.string(), v.parseJson(), PULL_REQUEST_SCHEMA), output).headRefName;
  }

  async stateOf(pullRequestUrl: string): Promise<PullRequestState> {
    const args = ["pr", "view", pullRequestUrl, "--json", "state,mergedAt"];

    // Merge handoff runs in the coordinator cycle. Bound private output and
    // own subprocess-group cleanup so an unavailable CLI cannot stall it.
    const output = this.commandRunner
      ? await this.commandRunner.read("gh", args, "")
      : await new LocalAgentCommand(process.env).read("gh", args, {
          timeoutMs: 10_000,
          maxBytes: 64 * 1024,
        });

    if (output === null) {
      throw new Error(`GitHub pull request merge status unavailable: ${pullRequestUrl}`);
    }

    const { state } = v.parse(v.pipe(v.string(), v.parseJson(), MERGE_SCHEMA), output);

    return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
  }
}
