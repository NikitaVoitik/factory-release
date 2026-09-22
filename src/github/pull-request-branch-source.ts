import * as v from "valibot";
import { SpawnCommandRunner, type OutputCommandRunner } from "../worker/command-runner.ts";

const PULL_REQUEST_SCHEMA = v.object({
  headRefName: v.pipe(v.string(), v.regex(/\S/u, "GitHub pull request branch must not be empty")),
});

export interface PullRequestBranchSource {
  branchFor(pullRequestUrl: string): Promise<string>;
}

export class GhPullRequestBranchSource implements PullRequestBranchSource {
  private readonly commandRunner: OutputCommandRunner;

  constructor(commandRunner: OutputCommandRunner = new SpawnCommandRunner()) {
    this.commandRunner = commandRunner;
  }

  async branchFor(pullRequestUrl: string): Promise<string> {
    const output = await this.commandRunner.read(
      "gh",
      ["pr", "view", pullRequestUrl, "--json", "headRefName"],
      "",
    );

    if (output === null) {
      throw new Error(`GitHub pull request could not be resolved: ${pullRequestUrl}`);
    }

    return v.parse(v.pipe(v.string(), v.parseJson(), PULL_REQUEST_SCHEMA), output).headRefName;
  }
}
