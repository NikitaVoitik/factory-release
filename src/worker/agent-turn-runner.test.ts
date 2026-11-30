import { describe, expect, it } from "vitest";
import * as v from "valibot";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { AgentTurnRunner, TurnDeferredError, type TurnImage } from "./agent-turn-runner.ts";
import { QaTurnWorkflow } from "./qa-turn-workflow.ts";

const runDecision = JSON.stringify({
  action: "run",
  reply: null,
  task: {
    title: "Check keyboard navigation",
    description: "Verify checkout keyboard navigation",
    pullRequests: [],
  },
});

const runWith = (pullRequest: Record<string, string>) =>
  JSON.stringify({
    action: "run",
    reply: null,
    task: { title: "Check", description: "Check it", pullRequests: [pullRequest] },
  });

describe("named agent text turns", () => {
  it("lets QA clarify without a task, then executes through regular QA and saves the result in the same conversation", async () => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const continued: { id: string; message: string; agent: string | undefined }[] = [];
    let taskId = "";

    const runner = new AgentTurnRunner({
      conversations: {
        start: async () => ({
          conversationId: "saved-qa-conversation",
          reply: JSON.stringify({ action: "reply", reply: "Which environment?", task: null }),
        }),
        continue: async (id, message, agent) => {
          continued.push({ id, message, agent });

          return {
            conversationId: id,
            reply: continued.length === 1 ? runDecision : "Untrusted model-only verdict: passed",
          };
        },
      },
      qa: new QaTurnWorkflow(store),
      wake: () => {
        const attempt = store.reserveNextWorkOrder("qa-attempt", digestAttemptCredential("token"));

        if (!attempt) {
          throw new Error("QA was not queued");
        }

        // The same snapshot must be consumable by the real QA worker boundary.
        expect(
          v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, JSON.parse(JSON.stringify(attempt))).task.source,
        ).toBe("agent");
        taskId = attempt.claim.taskId;
        store.failAttempt(taskId, attempt.attemptId, "qa");
        runner.notifyProgress();
      },
    });

    try {
      const first = await runner.executeTurn({
        agentName: "qa",
        sessionRef: null,
        message: "Can you check checkout?",
      });

      expect(first.sessionRef).toBe("saved-qa-conversation");
      expect(first.reply).toContain("Which environment?");
      expect(first.reply).toContain("no checks run");
      expect(store.getQueuedEntries()).toEqual([]);

      const second = await runner.executeTurn({
        agentName: "qa",
        sessionRef: first.sessionRef,
        message: "Run it on staging, checking keyboard navigation",
      });

      expect(second.sessionRef).toBe(first.sessionRef);
      expect(second.reply).toContain("without an accepted QA report");
      expect(second.reply).not.toContain("model-only verdict");
      expect(continued).toHaveLength(2);
      expect(continued.every((turn) => turn.id === first.sessionRef && turn.agent === "qa")).toBe(
        true,
      );
      expect(continued[0]?.message).toContain("Run it on staging");
      expect(continued[1]?.message).toContain(second.reply);
      expect(store.getTask(taskId)).toMatchObject({
        source: "agent",
        sourceId: first.sessionRef,
      });
      expect(store.getTaskQueueEntries(taskId).map((entry) => entry.workType)).toEqual(["qa"]);
    } finally {
      runner.stop();
      database.$client.close();
    }
  });

  it("supports QA conversation without an execution backend, but fails closed on a run request", async () => {
    const runner = new AgentTurnRunner({
      conversations: {
        start: async () => ({
          conversationId: "qa-session",
          reply: JSON.stringify({
            action: "reply",
            reply: "I can explain the QA flow.",
            task: null,
          }),
        }),
        continue: async (id) => ({ conversationId: id, reply: runDecision }),
      },
    });

    const result = await runner.executeTurn({
      agentName: "qa",
      sessionRef: null,
      message: "What checks do you perform?",
    });

    expect(result.reply).toContain("I can explain");
    await expect(
      runner.executeTurn({ agentName: "qa", sessionRef: result.sessionRef, message: "Run them" }),
    ).rejects.toThrow("QA execution requires the regular QA workflow");
  });

  // ECM-3281: a user wrote "repo: example-org/client" and the agent copied it.
  it("admits a run whose PR repository carries the example-org owner, as the bare repository", async () => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const admitted: unknown[] = [];

    const runner = new AgentTurnRunner({
      conversations: {
        start: async () => ({
          conversationId: "qa-session",
          reply: JSON.stringify({
            action: "run",
            reply: null,
            task: {
              title: "QA ECM-3281 on staging",
              description: "Verify the credit states",
              pullRequests: [
                {
                  repository: "example-org/client",
                  branch: "fix/credit-status-raw-balance",
                  url: "https://github.com/example-org/client/pull/2019",
                },
              ],
            },
          }),
        }),
        continue: async (id) => ({ conversationId: id, reply: "Recorded" }),
      },
      qa: new QaTurnWorkflow(store),
      wake: () => {
        const work = store.reserveNextWorkOrder("qa-attempt", digestAttemptCredential("token"));

        if (!work) {
          throw new Error("QA was not queued");
        }

        admitted.push(...work.task.pullRequests);
        store.failAttempt(work.claim.taskId, work.attemptId, "qa");
        runner.notifyProgress();
      },
    });

    try {
      await runner.executeTurn({ agentName: "qa", sessionRef: null, message: "QA client#2019" });

      expect(admitted).toEqual([
        expect.objectContaining({
          repository: "client",
          branch: "fix/credit-status-raw-balance",
          url: "https://github.com/example-org/client/pull/2019",
        }),
      ]);
    } finally {
      runner.stop();
      database.$client.close();
    }
  });

  it.each([
    ["not JSON", "not JSON"],
    [JSON.stringify({ action: "reply", reply: "Passed", task: { title: "unexpected" } }), "task"],
    [JSON.stringify({ action: "run", reply: "Passed", task: null }), "reply"],
    [JSON.stringify({ action: "reply", reply: " ", task: null }), "reply"],
    [
      JSON.stringify({
        action: "run",
        reply: null,
        task: { title: "Check", description: " ", pullRequests: [] },
      }),
      "task.description",
    ],
    // The owner prefix never widens the repository allowlist or its owner.
    [
      runWith({
        repository: "example-org/unknown",
        branch: "main",
        url: "https://github.com/example-org/unknown/pull/1",
      }),
      "task.pullRequests.0.repository",
    ],
    [
      runWith({
        repository: "other-org/client",
        branch: "main",
        url: "https://github.com/example-org/client/pull/1",
      }),
      "task.pullRequests.0.repository",
    ],
  ])("rejects malformed or contradictory QA actions before admission: %s", async (reply, at) => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);

    const runner = new AgentTurnRunner({
      conversations: {
        start: async () => ({ conversationId: "qa-session", reply }),
        continue: async () => {
          throw new Error("Should not continue");
        },
      },
      qa: new QaTurnWorkflow(store),
    });

    try {
      await expect(
        runner.executeTurn({ agentName: "qa", sessionRef: null, message: "Check checkout" }),
      ).rejects.toThrow(`Agent returned an invalid QA turn action (${at})`);
      expect(store.getQueuedEntries()).toEqual([]);
    } finally {
      database.$client.close();
    }
  });

  // A deferral is retry-safe only before anything ran. Once QA has run, a retry
  // would ask the conversation again and could start a duplicate QA run.
  it.each([
    ["fails", new Error("Checkpoint upload failed"), "Checkpoint upload failed"],
    [
      "finds the QA slot busy",
      new TurnDeferredError("QA is running another task"),
      "QA result could not be recorded: QA is running another task",
    ],
  ])(
    "does not finish or retry a QA turn if saving its authoritative result %s",
    async (_case, failure, expected) => {
      const database = openFactoryDatabase(":memory:");
      const store = new TaskStore(database);

      const runner = new AgentTurnRunner({
        conversations: {
          start: async () => ({ conversationId: "qa-session", reply: runDecision }),
          continue: async () => {
            throw failure;
          },
        },
        qa: new QaTurnWorkflow(store),
        wake: () => {
          const work = store.reserveNextWorkOrder("qa-attempt", digestAttemptCredential("token"));

          if (!work) {
            throw new Error("QA was not queued");
          }

          store.failAttempt(work.claim.taskId, work.attemptId, "qa");
          runner.notifyProgress();
        },
      });

      try {
        const settled = runner.executeTurn({
          agentName: "qa",
          sessionRef: null,
          message: "Run QA",
        });

        await expect(settled).rejects.toThrow(expected);
        await expect(settled).rejects.not.toBeInstanceOf(TurnDeferredError);
      } finally {
        runner.stop();
        database.$client.close();
      }
    },
  );

  it("passes images only to a backend that accepts them and tells other agents they were dropped", async () => {
    const image = { name: "screen.png", bytes: Buffer.from("png") };
    const calls: { message: string; images: unknown }[] = [];

    const backend = (accepts: boolean) => ({
      imageLimit: accepts ? { count: 8, bytes: 1024 } : undefined,
      start: async (
        _name: string,
        message: string,
        _source?: string,
        images?: readonly TurnImage[],
      ) => {
        calls.push({ message, images });

        return { conversationId: "c", reply: "ok" };
      },
      continue: async () => ({ conversationId: "c", reply: "ok" }),
    });

    const runner = new AgentTurnRunner({
      conversations: backend(false),
      softwareConversations: backend(true),
    });

    await runner.executeTurn({
      agentName: "software",
      sessionRef: null,
      message: "Fix this",
      images: [image],
    });
    await runner.executeTurn({
      agentName: "other",
      sessionRef: null,
      message: "Look at this",
      images: [image],
    });

    expect(calls).toEqual([
      { message: "Fix this", images: [image] },
      {
        message:
          "Look at this\n\n[Factory: 1 attached image(s) were not delivered because this agent cannot view images yet. Tell the user if they matter.]",
        images: [],
      },
    ]);
  });
});
