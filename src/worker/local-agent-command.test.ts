import { expect, it } from "vitest";
import { LocalAgentCommand } from "./local-agent-command.ts";

// Primary owner: the real child-process timeout, not a fake timer or source grep.
it("honors an operator-configured agent deadline and stops a hung process", async () => {
  const command = new LocalAgentCommand({
    ...process.env,
    FACTORY_AGENT_RUN_TIMEOUT_MS: "100",
  });

  await expect(
    command.run(
      process.execPath,
      ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
      "",
    ),
  ).rejects.toThrow("timed out");
}, 5_000);

it.each(["0", "-1", "NaN", "1.5"])(
  "rejects an invalid agent deadline before launching: %s",
  async (value) => {
    const command = new LocalAgentCommand({ FACTORY_AGENT_RUN_TIMEOUT_MS: value });
    await expect(command.run("/must-not-launch", [], "")).rejects.toThrow(
      "FACTORY_AGENT_RUN_TIMEOUT_MS",
    );
  },
);
