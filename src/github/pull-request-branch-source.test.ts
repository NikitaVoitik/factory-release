import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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
        args: [
          "pr",
          "view",
          "https://github.com/example-org/client/pull/42",
          "--json",
          "headRefName",
        ],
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

  it.each(["timeout", "overflow"] as const)(
    "bounds the default merge CLI read and reaps its process group on %s",
    async (failure) => {
      const directory = mkdtempSync(join(tmpdir(), "factory-gh-bounds-"));
      const pidFile = join(directory, "pid");
      writeFileSync(
        join(directory, "gh"),
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
${
  failure === "timeout"
    ? 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'
    : 'process.stdout.write(" ".repeat(1024 * 1024) + JSON.stringify({state:"MERGED",mergedAt:"2026-10-05T17:00:00Z"}));'
}
`,
        { mode: 0o700 },
      );
      vi.stubEnv("PATH", `${directory}:${process.env.PATH ?? ""}`);
      let guard: NodeJS.Timeout | undefined;

      try {
        const source = new GhPullRequestBranchSource();
        // The test guard owns cleanup below even on pre-fix code; production
        // must terminate/reap the CLI itself, not merely race its promise.
        await expect(
          Promise.race([
            source.stateOf("https://github.com/example-org/server/pull/733"),
            new Promise<never>((_resolve, reject) => {
              guard = setTimeout(
                () => reject(new Error("Test guard expired without CLI cleanup")),
                13_000,
              );
            }),
          ]),
        ).rejects.toThrow(/bounds/u);
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
        expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/u);
      } finally {
        clearTimeout(guard);
        vi.unstubAllEnvs();

        try {
          // Pre-fix negative control must not leak its hanging fake CLI.
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // Already reaped or never launched.
        }

        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000,
  );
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
