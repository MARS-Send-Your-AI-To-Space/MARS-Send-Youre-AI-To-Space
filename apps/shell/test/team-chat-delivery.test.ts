import { expect, test } from "bun:test";
import { FIXTURE, FixtureTeamService } from "@mars/team-chat";
import { createTeamChatBridge } from "../src/main/team-chat-bridge";
import type { ShellElement } from "../src/renderer/dom";
import { createTeamChatController } from "../src/renderer/team-chat-controller";
import {
  TEAM_CHAT_METHODS,
  type TeamChatBridgeApi,
} from "../src/shared/team-chat";

function toTeamChatApi(bridge: ReturnType<typeof createTeamChatBridge>) {
  const methods: Record<string, (params: unknown) => Promise<unknown>> = {};
  for (const method of TEAM_CHAT_METHODS)
    methods[method] = (params) => bridge.call(method, params);
  return methods as unknown as TeamChatBridgeApi;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error("timed out waiting for Team Chat refresh");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("open Team Chat refreshes delivered messages and retries after a disconnect", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({ service: new FixtureTeamService() }),
  );
  const initial = await base["team.state"]({});
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const conversationId = initial.value.conversations[0]?.conversation_id;
  if (!conversationId) throw new Error("fixture has no conversation");

  let failNextOpen = false;
  let openCalls = 0;
  const api: TeamChatBridgeApi = {
    ...base,
    "team.open": async (params) => {
      openCalls++;
      if (failNextOpen) {
        failNextOpen = false;
        return { ok: false, code: "unavailable" };
      }
      return base["team.open"](params);
    },
  };
  const controller = createTeamChatController(
    api,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 10 },
  );

  try {
    await controller.open();
    const sent = await base["team.send"]({
      input: {
        conversation_id: conversationId,
        body: "poll delivery marker",
        client_message_id: "poll-delivery-marker",
        reply_to: null,
        references: [],
      },
    });
    expect(sent.ok).toBe(true);
    failNextOpen = true;
    await waitFor(
      () =>
        controller
          .view([])
          .activeView?.messages.some(
            (message) => message.body === "poll delivery marker",
          ) ?? false,
    );
    expect(controller.view([]).notice).toBeUndefined();

    const callsAtClose = openCalls;
    controller.close();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(openCalls).toBe(callsAtClose);
  } finally {
    controller.close();
  }
});

test("delivery refresh preserves the loaded history boundary when no messages arrive", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({ service: new FixtureTeamService() }),
  );
  const initial = await base["team.state"]({});
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const conversationId = initial.value.conversations[0]?.conversation_id;
  if (!conversationId) throw new Error("fixture has no conversation");

  for (const index of Array.from({ length: 25 }, (_, index) => index)) {
    const sent = await base["team.send"]({
      input: {
        conversation_id: conversationId,
        body: `history boundary marker ${index}`,
        client_message_id: `history-boundary-${index}`,
        reply_to: null,
        references: [],
      },
    });
    if (!sent.ok) throw new Error(`fixture send failed: ${sent.code}`);
  }

  const controller = createTeamChatController(
    base,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 10 },
  );

  try {
    await controller.open();
    const before = controller.view([]).activeView;
    if (!before) throw new Error("fixture conversation did not open");
    expect(before.messages).toHaveLength(20);
    await waitFor(() => controller.view([]).activeView !== before);

    const after = controller.view([]).activeView;
    expect(after?.messages.map((message) => message.message_id)).toEqual(
      before.messages.map((message) => message.message_id),
    );
    expect(after?.older_cursor).toBe(before.older_cursor);
  } finally {
    controller.close();
  }
});

test("delivery refresh backfills messages after an empty conversation receives a backlog", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({
      service: new FixtureTeamService({
        dataset: { ...FIXTURE, messages: [], reactions: [], shares: [] },
      }),
    }),
  );
  const initial = await base["team.state"]({});
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const conversationId = initial.value.conversations[0]?.conversation_id;
  if (!conversationId) throw new Error("fixture has no conversation");

  let holdLatestPage = false;
  let olderPageCalls = 0;
  const api: TeamChatBridgeApi = {
    ...base,
    "team.open": async (params) => {
      if (params.before !== undefined) olderPageCalls++;
      if (holdLatestPage && params.before === undefined)
        return { ok: false, code: "unavailable" };
      return base["team.open"](params);
    },
  };
  const controller = createTeamChatController(
    api,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 10 },
  );

  try {
    await controller.open();
    expect(controller.view([]).activeView?.messages).toEqual([]);
    holdLatestPage = true;
    const markerBodies = Array.from(
      { length: 250 },
      (_, index) => `empty-chat backlog marker ${index}`,
    );
    for (const [index, body] of markerBodies.entries()) {
      const sent = await base["team.send"]({
        input: {
          conversation_id: conversationId,
          body,
          client_message_id: `empty-chat-backlog-${index}`,
          reply_to: null,
          references: [],
        },
      });
      if (!sent.ok) throw new Error(`fixture send failed: ${sent.code}`);
    }

    holdLatestPage = false;
    await waitFor(() => {
      const messages = controller.view([]).activeView?.messages ?? [];
      return (
        messages.filter((message) =>
          message.body.startsWith("empty-chat backlog marker "),
        ).length === markerBodies.length
      );
    });

    expect(olderPageCalls).toBeGreaterThanOrEqual(2);
  } finally {
    controller.close();
  }
});

test("delivery refresh does not mark messages read while search results replace the feed", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({ service: new FixtureTeamService() }),
  );
  const initial = await base["team.state"]({});
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const conversationId = initial.value.conversations[0]?.conversation_id;
  if (!conversationId) throw new Error("fixture has no conversation");

  let markReadCalls = 0;
  const api: TeamChatBridgeApi = {
    ...base,
    "team.markRead": async (params) => {
      markReadCalls++;
      return base["team.markRead"](params);
    },
  };
  const controller = createTeamChatController(
    api,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 30 },
  );

  try {
    await controller.open();
    controller.view([]).onSearch?.("no matching message phrase");
    await waitFor(() => controller.view([]).searchHits !== undefined);
    const readsWhileSearching = markReadCalls;

    const sent = await base["team.send"]({
      input: {
        conversation_id: conversationId,
        body: "hidden search delivery marker",
        client_message_id: "hidden-search-delivery-marker",
        reply_to: null,
        references: [],
      },
    });
    expect(sent.ok).toBe(true);
    await waitFor(
      () =>
        controller
          .view([])
          .activeView?.messages.some(
            (message) => message.body === "hidden search delivery marker",
          ) ?? false,
    );

    expect(controller.view([]).searchHits).toEqual([]);
    expect(markReadCalls).toBe(readsWhileSearching);
  } finally {
    controller.close();
  }
});

test("delivery refresh loads every page skipped between successful polls", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({ service: new FixtureTeamService() }),
  );
  const initial = await base["team.state"]({});
  expect(initial.ok).toBe(true);
  if (!initial.ok) return;
  const conversationId = initial.value.conversations[0]?.conversation_id;
  if (!conversationId) throw new Error("fixture has no conversation");

  let holdLatestPage = false;
  let olderPageCalls = 0;
  const api: TeamChatBridgeApi = {
    ...base,
    "team.open": async (params) => {
      if (params.before !== undefined) olderPageCalls++;
      if (holdLatestPage && params.before === undefined)
        return { ok: false, code: "unavailable" };
      return base["team.open"](params);
    },
  };
  const controller = createTeamChatController(
    api,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 10 },
  );

  try {
    await controller.open();
    holdLatestPage = true;
    const markerBodies = Array.from(
      { length: 250 },
      (_, index) => `poll backlog marker ${index}`,
    );
    for (const [index, body] of markerBodies.entries()) {
      const sent = await base["team.send"]({
        input: {
          conversation_id: conversationId,
          body,
          client_message_id: `poll-backlog-${index}`,
          reply_to: null,
          references: [],
        },
      });
      if (!sent.ok) throw new Error(`fixture send failed: ${sent.code}`);
    }

    holdLatestPage = false;
    await waitFor(() => {
      const messages = controller.view([]).activeView?.messages ?? [];
      return (
        messages.filter((message) =>
          message.body.startsWith("poll backlog marker "),
        ).length === markerBodies.length
      );
    });

    expect(olderPageCalls).toBeGreaterThanOrEqual(2);
  } finally {
    controller.close();
  }
});

test("delivery refresh clears the blocking error after an initial open recovers", async () => {
  const base = toTeamChatApi(
    createTeamChatBridge({ service: new FixtureTeamService() }),
  );
  let failInitialOpen = true;
  const api: TeamChatBridgeApi = {
    ...base,
    "team.open": async (params) => {
      if (failInitialOpen) {
        failInitialOpen = false;
        return { ok: false, code: "unavailable" };
      }
      return base["team.open"](params);
    },
  };
  const controller = createTeamChatController(
    api,
    { querySelectorAll: () => [] } as unknown as ShellElement,
    () => {},
    () => {},
    { deliveryPollIntervalMs: 10 },
  );

  try {
    await controller.open();
    expect(controller.view([]).error).toBe("Team chat error: unavailable");
    await waitFor(() => controller.view([]).activeView !== undefined);
    expect(controller.view([]).error).toBeUndefined();
  } finally {
    controller.close();
  }
});
