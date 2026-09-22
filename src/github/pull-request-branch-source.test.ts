import { describe, expect, it } from "vitest";
import type { OutputCommandRunner } from "../worker/command-runner.ts";
import { GhPullRequestBranchSource } from "./pull-request-branch-source.ts";

describe("GhPullRequestBranchSource", () => {
  it("reads only the pull request head branch through the authenticated GitHub CLI", async () => {
    const runner = new RecordingCommandRunner('{"headRefName":"fix/board-loading"}');
    const source = new GhPullRequestBranchSource(runner);

    await expect(source.branchFor("https://github.com/example-org/client/pull/42")).resolves.toBe(
      "fix/board-loading",
    );
    expect(runner.calls).toEqual([
      {
        executable: "gh",
        args: ["pr", "view", "https://github.com/example-org/client/pull/42", "--json", "headRefName"],
        input: "",
      },
    ]);
  });

  it.each([
    [null, "could not be resolved"],
    ["{}", 'Expected "headRefName"'],
    ['{"headRefName":""}', "GitHub pull request branch must not be empty"],
    ["not JSON", "Invalid JSON"],
  ])("rejects an unavailable or invalid GitHub response", async (output, expected) => {
    const source = new GhPullRequestBranchSource(new RecordingCommandRunner(output));

    await expect(source.branchFor("https://github.com/example-org/client/pull/42")).rejects.toThrow(
      expected,
    );
  });
});

class RecordingCommandRunner implements OutputCommandRunner {
  readonly calls: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly input: string;
  }[] = [];

  private readonly output: string | null;

  constructor(output: string | null) {
    this.output = output;
  }

  async run(): Promise<boolean> {
    return true;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    this.calls.push({ executable, args, input });

    return this.output;
  }
}
