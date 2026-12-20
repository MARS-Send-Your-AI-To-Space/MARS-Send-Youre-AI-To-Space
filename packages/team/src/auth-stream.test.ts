import { expect, test } from "bun:test";
import { fixture, OTHER_TEAM, TEAM } from "../test/fixture";
import {
  createGitHubAuthenticator,
  createVerifiedTokenAuthenticator,
  issueVerifiedToken,
} from "./auth";
import type { ConversationViewResult, MessageView } from "./protocol";
import { EventStream } from "./server";

async function createDm(f: ReturnType<typeof fixture>) {
  const dm = await f.ok<ConversationViewResult>(
    "alice",
    "conversations.create_dm",
    { peer_user_id: "bob" },
  );
  return dm.conversation.conversation_id;
}

test("JWT expiry stops only that reader; a new token resumes from its cursor and rechecks membership", async () => {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let now = 1_700_000_000;
  const issue = (sub: string, ttl: number) =>
    issueVerifiedToken(
      { sub, exp: now + ttl, team_ids: [TEAM, OTHER_TEAM] },
      secret,
    );
  const tokens = { alice: issue("alice", 10), bob: issue("bob", 100) };
  const authenticator = createVerifiedTokenAuthenticator({
    secret,
    nowSeconds: () => now,
    clockSkewSeconds: 2,
    resolveTeams: (id): readonly string[] => f.store.activeTeamIds(id),
  });
  const f = fixture({
    identity: { authenticator, tokens },
    limits: { max_open_streams_per_user: 1 },
  });
  try {
    const conversation_id = await createDm(f);
    const cursor = (after_event_seq: number) => [
      { conversation_id, after_event_seq },
    ];
    const denied = await f.stream("alice", cursor(0), { team_id: OTHER_TEAM });
    expect(denied.status).toBe(403);
    const alice = await f.stream("alice", cursor(0));
    const bob = await f.stream("bob", cursor(0));
    expect(alice.status).toBe(200);
    expect(bob.status).toBe(200);
    now += 11;
    const first = await f.ok<MessageView>("alice", "messages.send", {
      conversation_id,
      client_message_id: "first",
      body: "still valid",
    });
    expect(first.author_id).toBe("alice");
    await alice.waitFor(() => alice.events.some((e) => e.kind === "message"));
    const last = alice.events.at(-1);
    if (!last) throw new Error("missing cursor");
    now += 1;
    const second = await f.ok<MessageView>("bob", "messages.send", {
      conversation_id,
      client_message_id: "second",
      body: "while disconnected",
    });
    expect(second.author_id).toBe("bob");
    await alice.waitFor(() => alice.ended);
    expect(alice.closes).toEqual([{ reason: "unavailable" }]);
    expect(alice.events.at(-1)).toEqual(last);
    await bob.waitFor(() =>
      bob.events.some((e) => e.message_seq === second.seq),
    );
    expect(bob.ended).toBe(false);
    const resume = cursor(last.event_seq);
    expect((await f.stream("alice", resume)).status).toBe(401);
    expect(
      (await f.rpc("alice", "messages.history", { conversation_id })).status,
    ).toBe(401);

    tokens.alice = issue("alice", 100);
    const renewed = await f.stream("alice", resume);
    expect(renewed.status).toBe(200);
    await renewed.waitFor(() => renewed.events.length > 0);
    expect([...alice.events, ...renewed.events]).toEqual(bob.events);
    f.store.removeTeamMember({ team_id: TEAM, user_id: "alice" });
    await renewed.waitFor(() => renewed.ended);
    expect(renewed.closes).toEqual([{ reason: "membership" }]);
    expect((await f.stream("alice", resume)).status).toBe(401);
    bob.abort();
  } finally {
    await f.close();
  }
});

test.each([0, 30_000])(
  "GitHub idle streams reauthenticate after the original deadline (cache TTL %i)",
  async (cacheTtlMs) => {
    let now = 0;
    let calls = 0;
    let revoked = false;
    const tokens = { alice: "synthetic-github-user" };
    const authenticator = createGitHubAuthenticator({
      nowMs: () => now,
      cacheTtlMs,
      allowedIds: [123],
      resolveTeams: () => [TEAM],
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        const bearer = new Headers(init?.headers).get("authorization");
        return revoked || bearer !== `Bearer ${tokens.alice}`
          ? new Response(null, { status: 401 })
          : Response.json({ id: 123, login: "alice" });
      }) as typeof fetch,
    });
    const f = fixture({
      identity: { authenticator, tokens },
      limits: { stream_heartbeat_ms: 50 },
    });
    try {
      const conversation_id = await createDm(f);
      now = 10_000;
      const cursors = [{ conversation_id, after_event_seq: 0 }];
      const stream = await f.stream("alice", cursors);
      expect(stream.status).toBe(200);
      expect(calls).toBe(cacheTtlMs ? 1 : 2);
      revoked = true;
      now = cacheTtlMs || now + 60_000;
      await stream.waitFor(() => stream.ended);
      expect(stream.closes).toEqual([{ reason: "unavailable" }]);
      expect((await f.stream("alice", cursors)).status).toBe(401);
      expect(calls).toBe(cacheTtlMs ? 2 : 3);
    } finally {
      await f.close();
    }
  },
);

test("a cached GitHub identity that expires during a request is verified again before opening the stream", async () => {
  const tokens = { alice: "local-github-identity" };
  let now = 0;
  let calls = 0;
  const github = createGitHubAuthenticator({
    nowMs: () => now,
    resolveTeams: () => [TEAM],
    fetch: (async (_input: RequestInfo | URL) => {
      calls++;
      return Response.json({ id: 123, login: "alice" });
    }) as typeof fetch,
  });
  const authenticator = {
    async authenticate(token: string) {
      const user = await github.authenticate(token);
      // The cached identity was valid at header check but not at dispatch.
      if (now === 59_999) now++;
      return user;
    },
  };
  const f = fixture({ identity: { authenticator, tokens } });
  try {
    const conversation_id = await createDm(f);
    now = 59_999;
    const stream = await f.stream("alice", [
      { conversation_id, after_event_seq: 0 },
    ]);
    expect(stream.status).toBe(200);
    expect(calls).toBe(2);
    stream.abort();
  } finally {
    await f.close();
  }
});

test("expiry discards undrained backfill before a slow reader can receive it", async () => {
  const f = fixture();
  try {
    const id = await createDm(f);
    let expired = false;
    const stream = new EventStream(
      f.store,
      { team_id: TEAM, user_id: "bob" },
      new Map([[id, 0]]),
      () => {},
      { user_id: "bob", team_ids: [TEAM], isExpired: () => expired },
    );
    const page = stream.initialPage();
    expect(page.length).toBeGreaterThan(0);
    const response = stream.response(page);
    expired = true;
    expect(await response.text()).toBe(
      'event: close\ndata: {"reason":"unavailable"}\n\n',
    );
  } finally {
    await f.close();
  }
});
