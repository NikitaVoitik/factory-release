import { writeFile } from "node:fs/promises";
import { expect, test, type TestInfo } from "@playwright/test";
import { SlackThreadRouter } from "../../src/slack/thread-router.ts";
import { SlackThreadStore, type SlackUserMessage } from "../../src/slack/thread-store.ts";
import { SlackTurnExecutor } from "../../src/slack/turn-executor.ts";
import { AgentTurnRunner } from "../../src/worker/agent-turn-runner.ts";
import { withOfflineWarmQa } from "./fixtures/offline-warm-qa.ts";

// Failure inventory: a Slack QA turn that meets a busy slot must not be blocked,
// must not run before the slot frees, must not lose or split follow-ups, must
// survive the router being replaced, and must still block on a faulty slot.

const answer = JSON.stringify({
  action: "reply",
  reply: "Checkout and the coupon field are covered.",
  task: null,
});

const thread = { workspaceId: "W", channelId: "C", threadTs: "100.000001" };

interface Moment {
  readonly event: string;
  readonly detail?: string | boolean | null;
  readonly thread?: string;
  readonly slot?: string;
}

type Worker = Parameters<Parameters<typeof withOfflineWarmQa>[2]>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });

  return { promise, resolve };
}

function message(ts: string, text: string): SlackUserMessage {
  return {
    ...thread,
    ts,
    userId: "U",
    text,
    eventId: `event-${ts}`,
    initialMention: ts === thread.threadTs,
  };
}

async function unexpected(): Promise<never> {
  throw new Error("Only QA conversations run in this scenario");
}

/** The production Slack turn path in front of the real warm QA coordinator. */
function slackQa(worker: Worker, timeline: Moment[]) {
  const store = new SlackThreadStore(worker.database);
  const turns: string[][] = [];
  const waiting = deferred<void>();
  const replied = deferred<string>();
  const blocked = deferred<string>();

  const agents = new AgentTurnRunner({
    conversations: { start: unexpected, continue: unexpected },
    qaConversations: worker.coordinator,
  });

  const executor = new SlackTurnExecutor({ agents });

  const note = (event: string, detail?: Moment["detail"]) =>
    timeline.push({
      event,
      detail,
      thread: store.get(thread)?.state,
      slot: worker.slot()?.state,
    });

  const router = new SlackThreadRouter({
    store,
    selectAgent: async () => "qa",
    executeTurn: (turn) => {
      turns.push(turn.messages.map(({ text }) => text));
      note("execute", turn.messages.length > 1 ? "with follow-up" : "first message");

      return executor.executeTurn(turn);
    },
    showProgress: async ({ agentName, waiting: isWaiting = false }) => {
      note(isWaiting ? "progress: waiting for the QA slot" : "progress", agentName);

      if (isWaiting) {
        waiting.resolve();
      }
    },
    postReply: async ({ text }) => {
      note("reply");
      replied.resolve(text);
    },
    onBlocked: (issue) => {
      note("blocked", issue.message);
      blocked.resolve(issue.message);
    },
    resumable: (binding) => worker.coordinator.admitsWaitingTurn(binding.id),
  });

  return {
    store,
    router,
    turns,
    waiting: waiting.promise,
    replied: replied.promise,
    blocked: blocked.promise,
  };
}

async function attachTimeline(testInfo: TestInfo, timeline: readonly Moment[]): Promise<void> {
  const path = testInfo.outputPath("slack-qa-slot-timeline.json");
  await writeFile(path, JSON.stringify(timeline, null, 2));
  await testInfo.attach("slack-qa-slot-timeline", { path, contentType: "application/json" });
}

test("a Slack QA turn waits for the busy slot, keeps its follow-up and answers once the slot frees", async ({
  request: _request,
}, testInfo) => {
  const timeline: Moment[] = [];
  let current: SlackThreadRouter | undefined;

  try {
    await withOfflineWarmQa(
      "success",
      testInfo,
      async (worker) => {
        // Another QA conversation holds the slot inside its native turn.
        const holder = worker.start();
        await worker.launched();
        const qa = slackQa(worker, timeline);
        current = qa.router;

        qa.router.accept(message("100.000001", "Is checkout ready?"));
        qa.router.start();
        await qa.waiting;
        const parked = qa.store.get(thread);
        expect(parked).toMatchObject({ state: "waiting", agentName: "qa", issue: null });
        expect(qa.store.activeTurns(), "a waiting turn does not hold deployment drain").toBe(0);
        expect(worker.coordinator.admitsWaitingTurn(parked?.id ?? "")).toBe(false);

        qa.router.accept(message("100.000002", "Also check the coupon field."));
        await qa.router.drain();
        expect(qa.turns).toHaveLength(1);
        expect(qa.store.get(thread)?.state).toBe("waiting");

        await worker.releaseTurn();
        await holder;
        expect(await qa.replied).toBe(
          "QA conversation — no checks run.\n\nCheckout and the coupon field are covered.",
        );
        await qa.router.drain();
        expect(qa.turns).toEqual([
          ["Is checkout ready?"],
          ["Is checkout ready?", "Also check the coupon field."],
        ]);
        expect(qa.store.get(thread)).toMatchObject({
          state: "idle",
          waitingSince: null,
          incorporatedTs: "100.000002",
        });
        expect(worker.lease()).toMatchObject({
          kind: "conversation",
          sourceRef: parked?.id,
          status: "completed",
        });
        expect(worker.lease()?.message).toContain("Also check the coupon field.");
        expect(await worker.nativeTurns()).toBe(2);
        expect(worker.receipt.starts).toBe(1);
        expect(worker.slot()?.state).toBe("idle");
        expect(qa.router.qaLine()).toEqual([]);
        qa.router.stop();
      },
      {
        codexReply: answer,
        holdTurns: true,
        turns: { line: () => current?.qaLine() ?? [], ready: () => current?.wake() },
        stateChanged: () => current?.wake(),
      },
    );
  } finally {
    await attachTimeline(testInfo, timeline);
  }
});

test("a waiting Slack QA turn survives replacing the router and resumes from SQLite", async ({
  request: _request,
}, testInfo) => {
  const timeline: Moment[] = [];
  let current: SlackThreadRouter | undefined;

  try {
    await withOfflineWarmQa(
      "success",
      testInfo,
      async (worker) => {
        const holder = worker.start();
        await worker.launched();
        const first = slackQa(worker, timeline);
        current = first.router;
        first.router.accept(message("100.000001", "Is checkout ready?"));
        first.router.start();
        await first.waiting;

        // The old router stops; the slot frees while no router is running.
        first.router.stop();
        await first.router.drain();
        current = undefined;
        await worker.releaseTurn();
        await holder;
        expect(worker.slot()?.state).toBe("idle");
        expect(first.store.get(thread)?.state).toBe("waiting");
        expect(first.turns).toHaveLength(1);

        const second = slackQa(worker, timeline);
        current = second.router;
        second.router.start();
        expect(await second.replied).toBe(
          "QA conversation — no checks run.\n\nCheckout and the coupon field are covered.",
        );
        await second.router.drain();
        expect(second.turns).toEqual([["Is checkout ready?"]]);
        expect(second.store.get(thread)).toMatchObject({
          state: "idle",
          waitingSince: null,
          agentName: "qa",
        });
        expect(await worker.nativeTurns()).toBe(2);
        second.router.stop();
      },
      {
        codexReply: answer,
        holdTurns: true,
        turns: { line: () => current?.qaLine() ?? [], ready: () => current?.wake() },
        stateChanged: () => current?.wake(),
      },
    );
  } finally {
    await attachTimeline(testInfo, timeline);
  }
});

test("a Slack QA turn arriving at a quarantined slot is blocked for an operator, not parked", async ({
  request: _request,
}, testInfo) => {
  const timeline: Moment[] = [];
  let current: SlackThreadRouter | undefined;

  try {
    await withOfflineWarmQa(
      "child-crash",
      testInfo,
      async (worker) => {
        await expect(worker.start()).rejects.toThrow("QA invocation is blocked");
        expect(worker.slot()?.state).toBe("quarantined");
        const qa = slackQa(worker, timeline);
        current = qa.router;
        qa.router.accept(message("100.000001", "Is checkout ready?"));
        qa.router.start();
        expect(await qa.blocked).toContain(
          "Warm QA slot is quarantined or its physical state is unverified",
        );
        await expect(qa.router.drain()).rejects.toThrow("quarantined");
        expect(qa.store.get(thread)).toMatchObject({ state: "blocked", waitingSince: null });
        expect(timeline.map(({ event }) => event)).not.toContain(
          "progress: waiting for the QA slot",
        );
        expect(qa.turns).toHaveLength(1);
        expect(await worker.nativeTurns()).toBe(1);
        qa.router.stop();
      },
      {
        turns: { line: () => current?.qaLine() ?? [], ready: () => current?.wake() },
        stateChanged: () => current?.wake(),
      },
    );
  } finally {
    await attachTimeline(testInfo, timeline);
  }
});
