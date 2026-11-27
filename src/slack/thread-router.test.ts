import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFactoryDatabase, type FactoryDatabase } from "../persistence/database.ts";
import {
  SlackThreadStore,
  type SlackUserMessage,
  type SlackSelectionRetryPins,
} from "./thread-store.ts";
import {
  SlackThreadRouter,
  type ExecuteTurnInput,
  type SlackThreadIssue,
} from "./thread-router.ts";
import { TurnDeferredError } from "../worker/agent-turn-runner.ts";

// Failure inventory: lost selection/execution/post claims must never replay; execution
// failure must not incorporate input; post failure must not undo saved execution;
// duplicate/out-of-order input must not create concurrent turns or reselect Jev;
// another SQLite connection must not steal a live claim.
const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const clean of cleanup.splice(0).toReversed()) {
    clean();
  }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "slack-router-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "factory.sqlite");

  function open() {
    const database = openFactoryDatabase(path);
    cleanup.push(() => database.$client.close());

    return database;
  }

  return { open, database: open() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

function message(ts = "100.000001", overrides: Partial<SlackUserMessage> = {}): SlackUserMessage {
  return {
    workspaceId: "W",
    channelId: "C",
    threadTs: "100.000001",
    ts,
    userId: "U",
    text: `text ${ts}`,
    eventId: `event-${ts}`,
    initialMention: ts === "100.000001",
    ...overrides,
  };
}

function router(
  database: FactoryDatabase,
  overrides: Partial<ConstructorParameters<typeof SlackThreadRouter>[0]> = {},
) {
  const calls: ExecuteTurnInput[] = [];
  // The timestamps of the messages each selection was shown.
  const selections: string[][] = [];
  const replies: string[] = [];
  const store = new SlackThreadStore(database);

  const instance = new SlackThreadRouter({
    store,
    selectAgent: async ({ messages }) => {
      selections.push(messages.map(({ ts }) => ts));

      return "jev";
    },
    executeTurn: async (input) => {
      calls.push(input);

      return { sessionRef: "existing-session", reply: "done" };
    },
    postReply: async ({ text }) => {
      replies.push(text);
    },
    ...overrides,
  });

  return { instance, store, calls, selections, replies };
}

async function fail(): Promise<never> {
  throw new Error("failure");
}

function receiptPin(input: SlackUserMessage) {
  return {
    eventId: input.eventId,
    ts: input.ts,
    userId: input.userId,
    initialMention: input.initialMention,
    textSha256: createHash("sha256").update(input.text).digest("hex"),
  };
}

function retryFixture(followup?: SlackUserMessage) {
  const { database, open } = fixture();
  const store = new SlackThreadStore(database);
  const original = message();
  store.admit(original);

  const claim = store.claim(original);

  if (!claim) {
    throw new Error("Fixture must acquire selection claim");
  }

  store.block(claim, "synthetic refresh_token_reused");

  const pins: SlackSelectionRetryPins = {
    key: {
      workspaceId: original.workspaceId,
      channelId: original.channelId,
      threadTs: original.threadTs,
    },
    claimId: claim.claimId,
    capturedTs: claim.capturedTs,
    issue: "synthetic refresh_token_reused",
    receipts: [receiptPin(original)],
  };

  if (followup) {
    store.admit(followup);
    pins.receipts.push(receiptPin(followup));
  }

  return { database, open, store, original, pins };
}

// Snapshot every application table, not just the binding: a refusal must not
// consume input, rewrite history, or alter unrelated execution/session records.
function rows(database: FactoryDatabase) {
  const tables = database.$client
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();

  return tables.map(({ name }) => [
    name,
    database.$client.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(),
  ]);
}

describe("explicit blocked selection release", () => {
  const pinCases: [string, (pins: SlackSelectionRetryPins) => void][] = [
    [
      "wrong workspace",
      (p) => {
        p.key.workspaceId = "other";
      },
    ],
    [
      "wrong channel",
      (p) => {
        p.key.channelId = "other";
      },
    ],
    [
      "wrong thread",
      (p) => {
        p.key.threadTs = "200.000001";
      },
    ],
    [
      "stale claim",
      (p) => {
        p.claimId = "11111111-1111-4111-8111-111111111111";
      },
    ],
    [
      "stale capture",
      (p) => {
        p.capturedTs = "100.000002";
      },
    ],
    [
      "wrong issue",
      (p) => {
        p.issue = "other";
      },
    ],
    [
      "wrong event",
      (p) => {
        p.receipts[0].eventId = "other";
      },
    ],
    [
      "wrong receipt ts",
      (p) => {
        p.receipts[0].ts = "100.000002";
      },
    ],
    [
      "wrong author",
      (p) => {
        p.receipts[0].userId = "other";
      },
    ],
    [
      "wrong content hash",
      (p) => {
        p.receipts[0].textSha256 = "0".repeat(64);
      },
    ],
    [
      "malformed claim",
      (p) => {
        p.claimId = "";
      },
    ],
    [
      "malformed capture",
      (p) => {
        p.capturedTs = "1e2";
      },
    ],
    [
      "malformed key timestamp",
      (p) => {
        p.key.threadTs = "100.1";
      },
    ],
    [
      "blank workspace",
      (p) => {
        p.key.workspaceId = " ";
      },
    ],
    [
      "blank channel",
      (p) => {
        p.key.channelId = "";
      },
    ],
    [
      "blank issue",
      (p) => {
        p.issue = " ";
      },
    ],
    [
      "blank event",
      (p) => {
        p.receipts[0].eventId = "";
      },
    ],
    [
      "blank author",
      (p) => {
        p.receipts[0].userId = " ";
      },
    ],
    [
      "malformed receipt timestamp",
      (p) => {
        p.receipts[0].ts = "100.1";
      },
    ],
    [
      "malformed hash",
      (p) => {
        p.receipts[0].textSha256 = "x".repeat(64);
      },
    ],
    [
      "missing receipt set",
      (p) => {
        Object.assign(p, { receipts: null });
      },
    ],
    [
      "missing key",
      (p) => {
        Object.assign(p, { key: null });
      },
    ],
    [
      "nonstring pin",
      (p) => {
        Object.assign(p, { issue: 42 });
      },
    ],
  ];

  it.each(pinCases)("refuses %s without changing any row", (_name, change) => {
    const { database, store, pins } = retryFixture();
    change(pins);
    const before = rows(database);
    expect(store.retryBlockedSelection(pins)).toBe("guard-mismatch");
    expect(rows(database)).toEqual(before);
  });

  const driftCases: [string, string][] = [
    ["missing original input", "DELETE FROM slack_messages"],
    ["incorporated input", "UPDATE slack_messages SET incorporated = 1"],
    ["changed content", "UPDATE slack_messages SET text = 'changed'"],
    ["noninitial input", "UPDATE slack_messages SET initial_mention = 0"],
    ["receipt workspace drift", "UPDATE slack_messages SET workspace_id = 'other'"],
    ["initial text drift", "UPDATE slack_threads SET initial_text = 'changed'"],
    ["selected agent", "UPDATE slack_threads SET agent_name = 'software'"],
    ["saved session", "UPDATE slack_threads SET session_ref = 'saved'"],
    ["incorporated watermark", "UPDATE slack_threads SET incorporated_ts = '100.000001'"],
    ["selecting state", "UPDATE slack_threads SET state = 'selecting'"],
    ["executing state", "UPDATE slack_threads SET state = 'executing'"],
    ["posting state", "UPDATE slack_threads SET state = 'posting'"],
    ["idle state", "UPDATE slack_threads SET state = 'idle', claim_id = NULL, captured_ts = NULL"],
    ["missing claim", "UPDATE slack_threads SET claim_id = NULL"],
    ["missing capture", "UPDATE slack_threads SET captured_ts = NULL"],
    ["missing binding", "DELETE FROM slack_messages; DELETE FROM slack_threads"],
    [
      "additional unincorporated input",
      `INSERT INTO slack_messages SELECT thread_id, workspace_id, 'extra', '100.000002', user_id, 'extra', 0, 0 FROM slack_messages`,
    ],
    [
      "additional incorporated history",
      `INSERT INTO slack_messages SELECT thread_id, workspace_id, 'extra', '99.000001', user_id, '', 0, 1 FROM slack_messages`,
    ],
    [
      "pending input",
      `INSERT INTO slack_pending_receipts SELECT thread_id, workspace_id, 'pending', '100.000002', user_id, 'extra', 0, 0 FROM slack_messages`,
    ],
    [
      "Cloud binding without turn",
      `INSERT INTO cloud_conversations SELECT '11111111-1111-4111-8111-111111111111', id, 'software', '{}', 'env', '${"a".repeat(64)}', NULL, 'creating', 0 FROM slack_threads`,
    ],
    [
      "Cloud binding with turn",
      `INSERT INTO cloud_conversations SELECT '11111111-1111-4111-8111-111111111111', id, 'software', '{}', 'env', '${"a".repeat(64)}', 'remote', 'running', 1 FROM slack_threads;
      INSERT INTO cloud_conversation_turns VALUES ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 1, 'submitting', NULL, NULL)`,
    ],
  ];

  it.each(driftCases)("refuses %s at the SQLite owner boundary", (_name, sql) => {
    const { database, store, pins } = retryFixture();
    database.$client.exec(sql);
    const before = rows(database);
    expect(store.retryBlockedSelection(pins)).toBe("guard-mismatch");
    expect(rows(database)).toEqual(before);
  });

  const setCases: [string, (pins: SlackSelectionRetryPins) => void, string?][] = [
    [
      "empty set",
      (p) => {
        p.receipts = [];
      },
    ],
    [
      "missing follow-up pin",
      (p) => {
        p.receipts.pop();
      },
    ],
    [
      "missing original pin",
      (p) => {
        p.receipts.shift();
      },
    ],
    [
      "duplicate event pin",
      (p) => {
        p.receipts[1].eventId = p.receipts[0].eventId;
      },
    ],
    [
      "duplicate timestamp pin",
      (p) => {
        p.receipts[1].ts = p.receipts[0].ts;
      },
    ],
    [
      "duplicate complete pin",
      (p) => {
        p.receipts.push({ ...p.receipts[1] });
      },
    ],
    [
      "unmatched follow-up event",
      (p) => {
        p.receipts[1].eventId = "unmatched";
      },
    ],
    [
      "wrong follow-up hash",
      (p) => {
        p.receipts[1].textSha256 = "0".repeat(64);
      },
    ],
    [
      "wrong follow-up author",
      (p) => {
        p.receipts[1].userId = "other";
      },
    ],
    [
      "wrong follow-up mention flag",
      (p) => {
        p.receipts[1].initialMention = true;
      },
    ],
    [
      "missing initial mention pin",
      (p) => {
        p.receipts[0].initialMention = false;
      },
    ],
    [
      "malformed mention flag",
      (p) => {
        Object.assign(p.receipts[1], { initialMention: 0 });
      },
    ],
    [
      "missing admitted follow-up",
      () => {},
      "DELETE FROM slack_messages WHERE initial_mention = 0",
    ],
    [
      "incorporated follow-up",
      () => {},
      "UPDATE slack_messages SET incorporated = 1 WHERE initial_mention = 0",
    ],
    [
      "follow-up workspace drift",
      () => {},
      "UPDATE slack_messages SET workspace_id = 'other' WHERE initial_mention = 0",
    ],
    [
      "follow-up body drift",
      () => {},
      "UPDATE slack_messages SET text = 'changed' WHERE initial_mention = 0",
    ],
    [
      "follow-up flag drift",
      () => {},
      "UPDATE slack_messages SET initial_mention = 1 WHERE initial_mention = 0",
    ],
    [
      "new unpinned message",
      () => {},
      `INSERT INTO slack_messages SELECT thread_id, workspace_id, 'new', '100.000003', user_id, 'new', 0, 0 FROM slack_messages WHERE initial_mention = 1`,
    ],
    [
      "original no longer captured boundary",
      (p) => {
        p.receipts[0].ts = "99.999999";
      },
      "UPDATE slack_messages SET ts = '99.999999' WHERE initial_mention = 1",
    ],
    [
      "nonoriginal first input",
      (p) => {
        p.receipts[1].ts = "99.999999";
      },
      "UPDATE slack_messages SET ts = '99.999999' WHERE initial_mention = 0",
    ],
  ];

  it.each(setCases)(
    "refuses %s in the complete receipt set without any writes",
    (_name, change, sql) => {
      const { database, store, pins } = retryFixture(message("100.000002"));
      change(pins);

      if (sql) {
        database.$client.exec(sql);
      }

      const before = rows(database);
      expect(store.retryBlockedSelection(pins)).toBe("guard-mismatch");
      expect(rows(database)).toEqual(before);
    },
  );

  it.each([
    { name: "original only", followup: undefined },
    { name: "regular follow-up", followup: message("100.000002") },
    { name: "re-mention follow-up", followup: message("100.000002", { initialMention: true }) },
  ])(
    "releases only state/claim/capture for $name and refuses a concurrent stale release",
    ({ followup }) => {
      const { database, open, store, pins, original } = retryFixture(followup);
      // Pins describe a set: caller ordering does not determine execution order.
      pins.receipts.reverse();
      const other = new SlackThreadStore(open());
      const before = rows(database);
      const binding = store.get(original);
      expect(store.retryBlockedSelection(pins)).toBe("released");
      expect(store.get(original)).toEqual({
        ...binding,
        state: "idle",
        claimId: null,
        capturedTs: null,
      });
      const after = rows(database);
      expect(after.filter(([name]) => name !== "slack_threads")).toEqual(
        before.filter(([name]) => name !== "slack_threads"),
      );
      expect(other.retryBlockedSelection(pins)).toBe("guard-mismatch");
      expect(rows(database)).toEqual(after);

      const fresh = other.claim(original);

      if (!fresh) {
        throw new Error("Released input must acquire fresh selection claim");
      }

      expect(fresh.claimId).not.toBe(pins.claimId);
      expect(fresh.binding.state).toBe("selecting");
      expect(fresh.messages).toEqual(followup ? [original, followup] : [original]);
      const claimed = rows(database);
      expect(store.retryBlockedSelection(pins)).toBe("guard-mismatch");
      expect(rows(database)).toEqual(claimed);
    },
  );

  it("routes the original synthetic question and pinned follow-up through fresh selection and posts exactly once", async (context) => {
    const { database, open } = fixture();
    const original = message();
    const failed = router(database, { selectAgent: fail });
    failed.instance.accept(original);
    failed.instance.start();
    await expect(failed.instance.drain()).rejects.toThrow("failure");
    failed.instance.stop();
    expect(failed.calls).toEqual([]);
    expect(failed.replies).toEqual([]);

    const followup = message("100.000002", { userId: "follow-up-author" });
    expect(failed.store.admit(followup)).toBe("accepted");

    const blocked = failed.store.get(original);

    if (!blocked?.claimId || !blocked.capturedTs || !blocked.issue) {
      throw new Error("Selector failure must retain exact blocked claim pins");
    }

    const pins: SlackSelectionRetryPins = {
      key: original,
      claimId: blocked.claimId,
      capturedTs: blocked.capturedTs,
      issue: blocked.issue,
      receipts: [receiptPin(followup), receiptPin(original)],
    };

    const retry = router(open());
    expect(retry.store.retryBlockedSelection(pins)).toBe("released");
    retry.instance.start();
    await retry.instance.drain();
    // Selection sees the whole first batch, not only the mention.
    expect(retry.selections).toEqual([[original.ts, followup.ts]]);
    expect(retry.calls).toEqual([
      {
        agentName: "jev",
        sessionRef: null,
        sourceRef: blocked.id,
        seenTs: null,
        messages: [original, followup],
      },
    ]);
    expect(retry.replies).toEqual(["done"]);
    expect(retry.store.get(original)).toMatchObject({
      state: "idle",
      agentName: "jev",
      sessionRef: "existing-session",
      incorporatedTs: followup.ts,
    });
    expect(retry.instance.accept(original)).toBe("duplicate");
    expect(retry.instance.accept(followup)).toBe("duplicate");
    await retry.instance.drain();
    expect(retry.calls).toHaveLength(1);
    expect(retry.replies).toHaveLength(1);
    expect(retry.store.retryBlockedSelection(pins)).toBe("guard-mismatch");
    retry.instance.stop();
    // Vitest's JSON reporter retains meta, so the synthetic receipt can be
    // independently inspected with --reporter=json --outputFile=<artifact>.
    Object.assign(context.task.meta, {
      selectionRetryReceipt: {
        receipts: pins.receipts,
        sourceRef: blocked.id,
        selected: retry.selections,
        executions: retry.calls.length,
        posts: retry.replies.length,
        finalBinding: retry.store.get(original),
      },
    });
  });
});

describe("durable Slack thread routing", () => {
  it("captures a boundary, batches pending authors in exact ts order, and binds once", async () => {
    const { database } = fixture();
    const entered = deferred<void>();
    const release = deferred<{ sessionRef: string; reply: string }>();
    const calls: ExecuteTurnInput[] = [];

    const { instance, store, selections } = router(database, {
      executeTurn: async (input) => {
        calls.push(input);

        if (calls.length === 1) {
          entered.resolve();

          return release.promise;
        }

        return { sessionRef: "existing-session", reply: "next" };
      },
    });

    expect(instance.accept(message())).toBe("accepted");
    instance.start();
    await entered.promise;
    expect(instance.accept(message())).toBe("duplicate");
    instance.accept(message("100.000003", { userId: "B" }));
    instance.accept(message("100.000002", { userId: "A" }));
    // Slack event delivery can lag creation: this input was not in the snapshot.
    instance.accept(message("99.999999", { userId: "late" }));
    expect(calls).toHaveLength(1);
    release.resolve({ sessionRef: "existing-session", reply: "first" });
    await instance.drain();
    expect(calls.map((call) => call.messages.map(({ ts, userId }) => [ts, userId]))).toEqual([
      [["100.000001", "U"]],
      [
        ["99.999999", "late"],
        ["100.000002", "A"],
        ["100.000003", "B"],
      ],
    ]);
    expect(calls.map(({ sessionRef }) => sessionRef)).toEqual([null, "existing-session"]);
    expect(selections).toEqual([["100.000001"]]);
    expect(store.get(message())?.incorporatedTs).toBe("100.000003");
    instance.accept(message("99.999998", { userId: "later" }));
    await instance.drain();
    expect(calls[2]?.messages.map(({ ts }) => ts)).toEqual(["99.999998"]);
    // The agent has seen the thread up to the previous boundary, never backwards.
    expect(calls.map(({ seenTs }) => seenTs)).toEqual([null, "100.000001", "100.000003"]);
    expect(store.get(message())?.incorporatedTs).toBe("100.000003");
    expect(instance.accept(message("99.999998", { eventId: "redelivery" }))).toBe("duplicate");
    instance.stop();
  });

  it("stages replies durably until the exact initial mention arrives without selecting unrelated threads", async () => {
    const { database, open } = fixture();
    const first = router(database);
    expect(
      first.instance.accept(
        message("200.000001", { threadTs: "200.000001", initialMention: false }),
      ),
    ).toBe("staged");
    expect(first.instance.accept(message("100.000002"))).toBe("staged");
    const second = router(open());
    second.instance.start();
    await second.instance.drain();
    expect(second.calls).toEqual([]);
    expect(second.selections).toEqual([]);
    expect(second.store.list()).toEqual([]);
    expect(second.instance.accept(message("100.000002", { eventId: "redelivery" }))).toBe(
      "duplicate",
    );
    expect(second.instance.accept(message("100.000003", { eventId: "event-100.000002" }))).toBe(
      "duplicate",
    );
    second.instance.accept(message());
    await second.instance.drain();
    expect(second.calls[0]?.messages.map(({ ts }) => ts)).toEqual(["100.000001", "100.000002"]);
    expect(second.store.list()).toHaveLength(1);
    second.instance.stop();
    const third = router(open());
    third.instance.accept(message("100.000003"));
    third.instance.start();
    await third.instance.drain();
    expect(third.selections).toEqual([]);
    expect(third.calls[0]?.sessionRef).toBe("existing-session");
    third.instance.stop();
  });

  it("rejects pending receipt overflow atomically and expires staging with an operational error", () => {
    const { database, open } = fixture();
    const store = new SlackThreadStore(database);

    for (let i = 2; i <= 101; i++) {
      expect(store.admit(message(`100.${String(i).padStart(6, "0")}`))).toBe("staged");
    }

    expect(() => store.admit(message("100.000102"))).toThrow(/pending.*per-thread.*100/i);
    const reopened = new SlackThreadStore(open());
    expect(reopened.admit(message())).toBe("accepted");
    expect(reopened.claim(message())?.messages).toHaveLength(101);
    expect(store.admit(message("200.000002", { threadTs: "200.000001" }))).toBe("staged");
    database.$client.prepare("UPDATE slack_pending_receipts SET expires_at = 0").run();
    expect(() =>
      reopened.admit(message("200.000001", { threadTs: "200.000001", initialMention: true })),
    ).toThrow(/pending.*expired.*reconcil/i);
    expect(reopened.get(message(undefined, { threadTs: "200.000001" }))).toBeUndefined();
  });

  it("enforces a global staging cap without losing existing pending receipts", () => {
    const { database } = fixture();
    const store = new SlackThreadStore(database);

    for (let i = 0; i < 1000; i++) {
      store.admit(message("100.000002", { channelId: `C${i}`, eventId: `E${i}` }));
    }

    expect(() =>
      store.admit(message("100.000002", { channelId: "overflow", eventId: "overflow" })),
    ).toThrow(/pending.*global.*1000/i);
    expect(store.admit(message(undefined, { channelId: "C0", eventId: "initial" }))).toBe(
      "accepted",
    );
    expect(store.claim(message(undefined, { channelId: "C0" }))?.messages).toHaveLength(2);
  });

  it.each(["selecting", "executing", "posting"] as const)(
    "never replays an uncertain %s claim on another connection or restart",
    async (phase) => {
      const { database, open } = fixture();
      const entered = deferred<void>();
      const release = deferred<void>();

      const first = router(database, {
        selectAgent: async () => {
          if (phase === "selecting") {
            entered.resolve();
            await release.promise;
          }

          return "jev";
        },
        executeTurn: async () => {
          if (phase === "executing") {
            entered.resolve();
            await release.promise;
          }

          return { sessionRef: "saved", reply: "done" };
        },
        postReply: async () => {
          if (phase === "posting") {
            entered.resolve();
            await release.promise;
          }
        },
      });

      first.instance.accept(message());
      first.instance.start();
      await entered.promise;
      const other = router(open());
      other.instance.start();
      other.instance.accept(message("100.000002"));
      await expect(other.instance.drain()).rejects.toThrow(/uncertain/i);
      expect(other.calls).toEqual([]);
      expect(other.selections).toEqual([]);
      expect(other.store.get(message())?.state).toBe(phase);
      other.instance.stop();
      first.instance.stop();
      release.resolve();
      await first.instance.drain();
    },
  );

  it.each(["selection", "execution", "post"] as const)(
    "surfaces %s failure without automatic replay and preserves the right boundary",
    async (phase) => {
      const { database, open } = fixture();

      const notices: SlackThreadIssue[] = [];
      const observed: SlackThreadIssue[] = [];
      const observe = (issue: SlackThreadIssue) => observed.push(issue);
      const notify = (issue: SlackThreadIssue) => notices.push(issue);

      const overrides: Partial<ConstructorParameters<typeof SlackThreadRouter>[0]> = {
        onIssue: observe,
        onBlocked: notify,
      };

      if (phase === "selection") {
        overrides.selectAgent = fail;
      } else if (phase === "execution") {
        overrides.executeTurn = fail;
      } else {
        overrides.postReply = fail;
      }

      const first = router(database, overrides);

      first.instance.accept(message());
      first.instance.start();
      await expect(first.instance.drain()).rejects.toThrow(/failure/);
      expect(first.store.get(message())).toMatchObject({
        state: "blocked",
        incorporatedTs: phase === "post" ? "100.000001" : null,
        sessionRef: phase === "post" ? "existing-session" : null,
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]?.binding).toEqual(first.store.get(message()));
      expect(observed).toEqual(notices);
      first.instance.stop();
      const reopened = router(open(), { onIssue: observe, onBlocked: notify });
      reopened.instance.accept(message("100.000002"));
      const beforeRestart = rows(database);
      reopened.instance.start();
      await expect(reopened.instance.drain()).rejects.toThrow(/failure/);
      reopened.instance.stop();
      reopened.instance.start();
      await expect(reopened.instance.drain()).rejects.toThrow(/failure/);
      expect(notices).toHaveLength(1);
      expect(observed).toHaveLength(2);
      expect(rows(database)).toEqual(beforeRestart);
      expect(reopened.calls).toEqual([]);
      expect(reopened.selections).toEqual([]);
      reopened.instance.stop();
    },
  );

  it("notifies each fresh blocked claim after explicit release, but not stored failures", async () => {
    const { database, store, original, pins } = retryFixture();
    const notices: SlackThreadIssue[] = [];
    const observed: SlackThreadIssue[] = [];

    const current = router(database, {
      selectAgent: fail,
      onIssue: (issue) => observed.push(issue),
      onBlocked: (issue) => notices.push(issue),
    });

    current.instance.start();
    await expect(current.instance.drain()).rejects.toThrow(/synthetic refresh_token_reused/);
    expect(notices).toEqual([]);
    expect(observed).toHaveLength(1);
    current.instance.stop();

    expect(store.retryBlockedSelection(pins)).toBe("released");
    current.instance.start();
    await expect(current.instance.drain()).rejects.toThrow(/failure/);
    expect(notices).toHaveLength(1);
    const firstFailure = store.get(original);

    if (!firstFailure?.claimId || !firstFailure.capturedTs || !firstFailure.issue) {
      throw new Error("Fresh failed selection must retain its owned claim");
    }

    current.instance.stop();
    expect(
      store.retryBlockedSelection({
        ...pins,
        claimId: firstFailure.claimId,
        capturedTs: firstFailure.capturedTs,
        issue: firstFailure.issue,
      }),
    ).toBe("released");
    current.instance.start();
    await expect(current.instance.drain()).rejects.toThrow(/failure/);
    expect(notices).toHaveLength(2);
    expect(notices.map(({ binding }) => binding.issue)).toEqual(["failure", "failure"]);
    expect(notices[1]?.binding.claimId).not.toBe(firstFailure.claimId);
    expect(observed).toHaveLength(3);
    expect(current.calls).toEqual([]);
    expect(current.replies).toEqual([]);
    current.instance.stop();
  });

  it("orders timestamps beyond floating point precision and isolates workspace bindings", async () => {
    const { database } = fixture();
    const { instance, calls, selections } = router(database);
    instance.accept(
      message("9999999999999.000002", { threadTs: "9999999999999.000001", initialMention: true }),
    );
    instance.accept(
      message("9999999999999.000001", { threadTs: "9999999999999.000001", initialMention: false }),
    );
    instance.accept(message(undefined, { workspaceId: "other" }));
    instance.start();
    await instance.drain();
    expect(calls.find((call) => call.messages.length === 2)?.messages.map(({ ts }) => ts)).toEqual([
      "9999999999999.000001",
      "9999999999999.000002",
    ]);
    expect(selections).toHaveLength(2);
    instance.stop();
  });
});

// Failure inventory for turns the QA slot cannot take yet: a deferral must not
// block the thread or consume input; a waiting turn must not resume while the
// slot owner refuses it, run concurrently with another waiter, resume from a
// stopped router, hold the shared line while stopped, or count as active work.
describe("Slack turns waiting for the QA slot", () => {
  function waitingRouter(
    database: FactoryDatabase,
    admits: (sourceRef: string) => boolean,
    overrides: Partial<ConstructorParameters<typeof SlackThreadRouter>[0]> = {},
  ) {
    const progress: { threadTs: string; agentName: string | null; waiting: boolean }[] = [];
    const blocked: SlackThreadIssue[] = [];
    let waiting = deferred<void>();

    const routed = router(database, {
      executeTurn: async () => {
        throw new TurnDeferredError("QA is running another task");
      },
      showProgress: async ({ threadTs, agentName, waiting: isWaiting = false }) => {
        progress.push({ threadTs, agentName, waiting: isWaiting });

        if (isWaiting) {
          waiting.resolve();
        }
      },
      onBlocked: (issue) => blocked.push(issue),
      resumable: (binding) => admits(binding.id),
      ...overrides,
    });

    return {
      ...routed,
      progress,
      blocked,
      waited: async () => {
        await waiting.promise;
        waiting = deferred<void>();
      },
    };
  }

  it("parks a deferred turn durably, keeps follow-ups, and resumes it once when the slot admits it", async () => {
    const { database } = fixture();
    let admit = false;
    const calls: ExecuteTurnInput[] = [];

    const { instance, store, selections, replies, progress, blocked, waited } = waitingRouter(
      database,
      () => admit,
      {
        executeTurn: async (input) => {
          calls.push(input);

          if (calls.length === 1) {
            throw new TurnDeferredError("QA is running another task");
          }

          return { sessionRef: "qa-session", reply: "answered" };
        },
      },
    );

    instance.accept(message());
    instance.start();
    await waited();
    const parked = store.get(message());
    expect(parked).toMatchObject({
      state: "waiting",
      agentName: "jev",
      claimId: null,
      capturedTs: null,
      issue: null,
      sessionRef: null,
      incorporatedTs: null,
    });
    expect(parked?.waitingSince).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(store.activeTurns()).toBe(0);
    expect(instance.qaLine()).toEqual([{ sourceRef: parked?.id, since: parked?.waitingSince }]);

    // A follow-up while the slot refuses the turn joins it instead of starting another.
    instance.accept(message("100.000002"));
    instance.wake();
    await instance.drain();
    expect(calls).toHaveLength(1);
    expect(store.get(message())?.state).toBe("waiting");

    admit = true;
    instance.wake();
    await instance.drain();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages.map(({ ts }) => ts)).toEqual(["100.000001", "100.000002"]);
    expect(calls[1]).toMatchObject({ agentName: "jev", sessionRef: null, seenTs: null });
    expect(selections).toEqual([["100.000001"]]);
    expect(replies).toEqual(["answered"]);
    expect(blocked).toEqual([]);
    expect(progress.map(({ agentName, waiting }) => [agentName, waiting])).toEqual([
      [null, false],
      ["jev", false],
      ["jev", true],
      ["jev", false],
    ]);
    expect(store.get(message())).toMatchObject({
      state: "idle",
      waitingSince: null,
      sessionRef: "qa-session",
      incorporatedTs: "100.000002",
    });
    expect(instance.qaLine()).toEqual([]);
    instance.stop();
  });

  it("does not resume or hold the line from a stopped router, and a replacement resumes from SQLite", async () => {
    const { database, open } = fixture();

    const first = waitingRouter(database, () => true, {
      executeTurn: async (input) => {
        first.calls.push(input);

        throw new TurnDeferredError("QA is running another task");
      },
    });

    first.instance.accept(message());
    first.instance.start();
    await first.waited();
    first.instance.stop();
    await first.instance.drain();
    expect(first.instance.qaLine()).toEqual([]);
    first.instance.wake();
    first.instance.accept(message("100.000002"));
    await first.instance.drain();
    expect(first.calls).toHaveLength(1);

    const second = router(open(), { resumable: () => true });
    second.instance.start();
    await second.instance.drain();
    expect(second.calls.map((call) => call.messages.map(({ ts }) => ts))).toEqual([
      ["100.000001", "100.000002"],
    ]);
    expect(second.selections).toEqual([]);
    expect(second.replies).toEqual(["done"]);
    expect(second.store.get(message())).toMatchObject({ state: "idle", waitingSince: null });
    second.instance.stop();
  });

  it("resumes only the head of the line and keeps a resumed turn at the head until it finishes", async () => {
    const { database } = fixture();
    const other = message("200.000001", { threadTs: "200.000001", initialMention: true });
    const entered = deferred<void>();
    const release = deferred<{ sessionRef: string; reply: string }>();
    let open = false;
    const order: string[] = [];

    const routed = waitingRouter(
      database,
      (sourceRef) => open && routed.instance.qaLine()[0]?.sourceRef === sourceRef,
      {
        executeTurn: async (input) => {
          order.push(input.messages[0]?.threadTs ?? "");

          if (!open) {
            throw new TurnDeferredError("QA is running another task");
          }

          if (input.messages[0]?.threadTs === "100.000001") {
            entered.resolve();

            return release.promise;
          }

          return { sessionRef: "second", reply: "second" };
        },
      },
    );

    routed.instance.accept(message());
    routed.instance.start();
    await routed.waited();
    routed.instance.accept(other);
    await routed.waited();
    const [head, next] = routed.instance.qaLine();
    expect([head?.sourceRef, next?.sourceRef]).toEqual([
      routed.store.get(message())?.id,
      routed.store.get(other)?.id,
    ]);

    open = true;
    routed.instance.wake();
    await entered.promise;
    // The resumed head keeps its place until it finishes, so the next waiter cannot start.
    routed.instance.wake();
    expect(routed.instance.qaLine()[0]?.sourceRef).toBe(head?.sourceRef);
    expect(routed.store.get(other)?.state).toBe("waiting");
    expect(routed.store.activeTurns()).toBe(1);
    release.resolve({ sessionRef: "first", reply: "first" });
    await routed.instance.drain();
    expect(order).toEqual(["100.000001", "200.000001", "100.000001", "200.000001"]);
    expect(routed.replies).toEqual(["first", "second"]);
    expect(routed.blocked).toEqual([]);
    routed.instance.stop();
  });
});
