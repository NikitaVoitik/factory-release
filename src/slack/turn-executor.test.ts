import { describe, expect, it } from "vitest";
import type { AgentTextTurn } from "../worker/agent-turn-runner.ts";
import { SlackFileTransportError, type SlackFileRef } from "./slack-client.ts";
import { SlackTurnExecutor } from "./turn-executor.ts";

describe("Slack text transport", () => {
  it.each(["software", "qa"])(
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

function ref(fileId: string, filename: string, mimeType: string | null): SlackFileRef {
  return { fileId, filename, mimeType, size: 10 };
}

describe("Slack attachments", () => {
  const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from("pixels")]);

  const message = {
    workspaceId: "T123",
    channelId: "C123",
    threadTs: "100.000001",
    ts: "100.000002",
    userId: "U123",
    text: "See attached",
  };

  it("delivers images read back from Slack and names every other attachment", async () => {
    const turns: AgentTextTurn[] = [];
    const lookups: unknown[][] = [];

    const executor = new SlackTurnExecutor({
      agents: {
        executeTurn: async (turn) => {
          turns.push(turn);

          return { sessionRef: "s", reply: "ok" };
        },
      },
      files: {
        threadFiles: async (...args) => {
          lookups.push(args);

          return new Map([
            [
              "100.000002",
              [
                ref("F1", "screen.png", "image/png"),
                ref("F2", "spec.pdf", "application/pdf"),
                ref("F3", "fake.png", "image/png"),
                ref("F4", "private.png", "image/png"),
              ],
            ],
            ["100.000003", [ref("F5", "second.png", "image/png")]],
          ]);
        },
        downloadFile: async (fileId) => {
          if (fileId === "F4") {
            throw new SlackFileTransportError("missing_scope", fileId, "files:read");
          }

          return {
            fileId,
            filename: fileId,
            mimeType: "image/png",
            bytes: fileId === "F3" ? Buffer.from("not an image") : PNG,
          };
        },
      },
    });

    await executor.executeTurn({
      agentName: "software",
      sessionRef: null,
      messages: [message, { ...message, ts: "100.000003", text: "" }],
    });

    expect(lookups).toEqual([["C123", "100.000001", ["100.000002", "100.000003"]]]);
    expect(turns[0]?.images).toEqual([
      { name: "screen.png", bytes: PNG },
      { name: "second.png", bytes: PNG },
    ]);
    expect(turns[0]?.message).toBe(
      [
        "[U123 @ 100.000002]",
        "See attached",
        '[attached image 1: "screen.png"]',
        '[attached file "spec.pdf" not delivered: only images are supported]',
        '[attached image "fake.png" not delivered: not a supported image within limits]',
        '[attached image "private.png" not delivered: the Slack app lacks files:read]',
        "",
        "[U123 @ 100.000003]",
        '[attached image 2: "second.png"]',
      ].join("\n"),
    );
  });

  it("runs the turn without attachments when the thread cannot be read", async () => {
    const turns: AgentTextTurn[] = [];
    const errors: string[] = [];

    const executor = new SlackTurnExecutor({
      agents: {
        executeTurn: async (turn) => {
          turns.push(turn);

          return { sessionRef: "s", reply: "ok" };
        },
      },
      files: {
        threadFiles: async () => {
          throw new Error("missing_scope");
        },
        downloadFile: async () => {
          throw new Error("unreachable");
        },
      },
      onError: (error) => errors.push(error.message),
    });

    await executor.executeTurn({ agentName: "software", sessionRef: null, messages: [message] });

    expect(turns[0]?.images).toBeUndefined();
    expect(turns[0]?.message).toBe("[U123 @ 100.000002]\nSee attached");
    expect(errors).toEqual(["Slack thread files could not be read: missing_scope"]);
  });
});
