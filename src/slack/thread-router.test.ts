import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFactoryDatabase, type FactoryDatabase } from "../persistence/database.ts";
import { SlackThreadStore, type SlackUserMessage } from "./thread-store.ts";
import { SlackThreadRouter, type ExecuteTurnInput } from "./thread-router.ts";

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
  const selections: string[] = [];
  const replies: string[] = [];
  const store = new SlackThreadStore(database);

  const instance = new SlackThreadRouter({
    store,
    selectAgent: async (text) => {
      selections.push(text);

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
    expect(selections).toEqual(["text 100.000001"]);
    expect(store.get(message())?.incorporatedTs).toBe("100.000003");
    instance.accept(message("99.999998", { userId: "later" }));
    await instance.drain();
    expect(calls[2]?.messages.map(({ ts }) => ts)).toEqual(["99.999998"]);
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

      const overrides: Partial<ConstructorParameters<typeof SlackThreadRouter>[0]> = {};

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
      first.instance.stop();
      const reopened = router(open());
      reopened.instance.accept(message("100.000002"));
      reopened.instance.start();
      await expect(reopened.instance.drain()).rejects.toThrow(/failure/);
      expect(reopened.calls).toEqual([]);
      expect(reopened.selections).toEqual([]);
      reopened.instance.stop();
    },
  );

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
