import { describe, expect, it } from "vitest";
import { SlackTurnExecutor } from "./turn-executor.ts";

describe("Slack text transport", () => {
  it.each(["analyst", "software", "qa"])(
    "passes %s the same text-turn contract, preserving authors and saved session",
    async (agentName) => {
      const calls: { agentName: string; sessionRef: string | null; message: string }[] = [];

      const executor = new SlackTurnExecutor({
        agents: {
          executeTurn: async (turn) => {
            calls.push(turn);

            return { sessionRef: "saved-session", reply: "Agent response" };
          },
        },
      });

      const message = {
        workspaceId: "T123",
        channelId: "C123",
        threadTs: "100.000001",
        ts: "100.000002",
        userId: "U123",
        text: "Please investigate",
      };

      const first = await executor.executeTurn({
        agentName,
        sessionRef: null,
        messages: [
          message,
          { ...message, ts: "100.000003", userId: "U456", text: "Also check keyboard navigation" },
        ],
      });

      await executor.executeTurn({
        agentName,
        sessionRef: first.sessionRef,
        messages: [{ ...message, text: "Follow up" }],
      });
      expect(first).toEqual({ sessionRef: "saved-session", reply: "Agent response" });
      expect(calls).toEqual([
        {
          agentName,
          sessionRef: null,
          message:
            "[U123 @ 100.000002]\nPlease investigate\n\n[U456 @ 100.000003]\nAlso check keyboard navigation",
        },
        {
          agentName,
          sessionRef: "saved-session",
          message: "[U123 @ 100.000002]\nFollow up",
        },
      ]);
    },
  );
});
