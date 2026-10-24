import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import * as v from "valibot";
import { afterEach, expect, it } from "vitest";
import { SlackClient } from "./slack-client.ts";
import { SlackMembership } from "./membership.ts";

// Ways a sender could drive Factory without being a full member of an approved workspace:
// - Slack Connect user posting in a shared channel (their own team_id, or is_stranger).
// - Multi-channel guest (is_restricted) or single-channel guest (is_ultra_restricted).
// - Deactivated account, or a bot/app user posting without bot_id.
// - A user Slack cannot resolve for this bot (user_not_found).
// - A users.info response missing the guest flags (must fail closed, not open).
// - users.info unavailable or rate limited (must not admit; caller leaves the event unACKed).
// - users:read scope absent (startup must fail rather than reject everyone silently).
// - A stale cached answer outliving a demotion or deactivation.

const member = {
  id: "U1",
  team_id: "T1",
  deleted: false,
  is_bot: false,
  is_restricted: false,
  is_ultra_restricted: false,
};

interface Fixture {
  users: Map<string, unknown>;
  lookups: string[];
  failure?: string;
  slack: SlackClient;
}

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function fixture(): Promise<Fixture> {
  const state: Omit<Fixture, "slack"> = { users: new Map(), lookups: [] };

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = "";

    for await (const chunk of request) {
      body += chunk;
    }

    response.setHeader("Content-Type", "application/json");

    if (request.url !== "/users.info") {
      response.end(JSON.stringify({ ok: false, error: "unknown_method" }));

      return;
    }

    const userId = new URLSearchParams(body).get("user") ?? "";
    state.lookups.push(userId);

    if (state.failure === "http") {
      response.writeHead(500).end();

      return;
    }

    if (state.failure) {
      response.end(JSON.stringify({ ok: false, error: state.failure }));

      return;
    }

    const user = state.users.get(userId);
    response.end(
      JSON.stringify(user ? { ok: true, user } : { ok: false, error: "user_not_found" }),
    );
  }

  const server = createServer((request, response) => {
    void respond(request, response).catch((error: Error) => response.destroy(error));
  });

  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = v.parse(v.object({ port: v.number() }), server.address()).port;

  return Object.assign(state, {
    slack: new SlackClient({ botToken: "synthetic", apiUrl: `http://127.0.0.1:${port}/` }),
  });
}

it.each([
  { name: "a full member of an approved workspace", user: member, admitted: true },
  {
    name: "a member of a second approved workspace",
    user: { ...member, team_id: "T2" },
    admitted: true,
  },
  {
    name: "a Slack Connect user from another organization",
    user: { ...member, team_id: "TEXTERNAL" },
    admitted: false,
  },
  {
    name: "an external user Slack marks as a stranger",
    user: { ...member, is_stranger: true },
    admitted: false,
  },
  { name: "a multi-channel guest", user: { ...member, is_restricted: true }, admitted: false },
  {
    name: "a single-channel guest",
    user: { ...member, is_restricted: true, is_ultra_restricted: true },
    admitted: false,
  },
  { name: "a deactivated account", user: { ...member, deleted: true }, admitted: false },
  { name: "a bot user", user: { ...member, is_bot: true }, admitted: false },
  {
    name: "a response without guest flags",
    user: { id: "U1", team_id: "T1", deleted: false, is_bot: false },
    admitted: false,
  },
  { name: "a user Slack cannot resolve", user: undefined, admitted: false },
])("decides $name: admitted=$admitted", async ({ user, admitted }) => {
  const f = await fixture();

  if (user) {
    f.users.set("U1", user);
  }

  const membership = new SlackMembership({ slack: f.slack, workspaceIds: ["T1", "T2"] });

  expect(await membership.admits("U1")).toBe(admitted);
  expect(f.lookups).toEqual(["U1"]);
});

it("reuses a decision until it expires, then sees a demotion", async () => {
  const f = await fixture();
  let now = 0;
  f.users.set("U1", member);

  const membership = new SlackMembership({
    slack: f.slack,
    workspaceIds: ["T1"],
    ttlMs: 1_000,
    now: () => now,
  });

  expect(await membership.admits("U1")).toBe(true);
  now = 999;
  f.users.set("U1", { ...member, is_restricted: true });
  expect(await membership.admits("U1")).toBe(true);
  expect(f.lookups).toEqual(["U1"]);
  now = 1_000;
  expect(await membership.admits("U1")).toBe(false);
  expect(f.lookups).toEqual(["U1", "U1"]);
});

it.each(["http", "ratelimited", "internal_error"])(
  "throws rather than deciding when Slack fails with %s, and retries on the next message",
  async (failure) => {
    const f = await fixture();
    f.users.set("U1", member);
    f.failure = failure;
    const membership = new SlackMembership({ slack: f.slack, workspaceIds: ["T1"] });

    await expect(membership.admits("U1")).rejects.toThrow("Slack users.info failed");
    f.failure = undefined;
    expect(await membership.admits("U1")).toBe(true);
    expect(f.lookups).toEqual(["U1", "U1"]);
  },
);

it("fails startup verification with the missing scope named", async () => {
  const f = await fixture();
  f.failure = "missing_scope";
  const membership = new SlackMembership({ slack: f.slack, workspaceIds: ["T1"] });

  await expect(membership.verify("UBOT")).rejects.toThrow(
    "Slack membership checks require the users:read bot scope",
  );
  f.failure = undefined;
  f.users.set("UBOT", { ...member, id: "UBOT", is_bot: true });
  await expect(membership.verify("UBOT")).resolves.toBeUndefined();
});
