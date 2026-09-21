import { describe, expect, it } from "vitest";
import { SpawnCommandRunner } from "./command-runner.ts";

describe("SpawnCommandRunner", () => {
  it.each([
    { exitCode: 0, expected: true },
    { exitCode: 1, expected: false },
  ])("maps command exit code $exitCode to $expected", async ({ exitCode, expected }) => {
    const runner = new SpawnCommandRunner();

    await expect(
      runner.run(
        process.execPath,
        ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.exit(${exitCode}))`],
        "input",
      ),
    ).resolves.toBe(expected);
  });

  it("captures and trims successful command output", async () => {
    const runner = new SpawnCommandRunner();

    await expect(
      runner.read(
        process.execPath,
        [
          "-e",
          'process.stdin.setEncoding("utf8"); let input = ""; process.stdin.on("data", (chunk) => input += chunk); process.stdin.on("end", () => console.log(`  ${input}  `));',
        ],
        "published",
      ),
    ).resolves.toBe("published");
  });

  it("returns null when an output command fails", async () => {
    const runner = new SpawnCommandRunner();

    await expect(runner.read(process.execPath, ["-e", "process.exit(1)"], "")).resolves.toBeNull();
  });
});
