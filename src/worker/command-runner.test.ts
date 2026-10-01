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

  it.each([0, 1])(
    "handles commands closing stdin before consuming input (exit %s)",
    async (code) => {
      const runner = new SpawnCommandRunner();

      const args = [
        "-e",
        `require("node:fs").closeSync(0); process.stdout.write("result"); process.exitCode = ${code};`,
      ];

      const input = "x".repeat(4 * 1024 * 1024);

      await expect(runner.run(process.execPath, args, input)).resolves.toBe(code === 0);
      await expect(runner.read(process.execPath, args, input)).resolves.toBe(
        code === 0 ? "result" : null,
      );
    },
  );

  it("rejects commands that cannot be spawned in both modes", async () => {
    const runner = new SpawnCommandRunner();
    const executable = "/nonexistent-factory-command";

    await expect(runner.run(executable, [], "input")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runner.read(executable, [], "input")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
