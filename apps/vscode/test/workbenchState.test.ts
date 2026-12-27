import { expect, test } from "bun:test";
import {
  acknowledgesDraft,
  chatAfterDeletion,
  restoreWorkbenchState,
} from "../src/webview/workbenchState";

const activeId = "6bd9a588-99e7-43ba-a674-840def2cb887";

test("deleting the active chat starts a clean conversation without carrying over consent", () => {
  const state = { activeId, draft: "Unsent message", consent: true };
  const nextId = "12345678-1234-4234-8234-000000000000";
  expect(chatAfterDeletion(state, activeId, () => nextId)).toEqual({
    activeId: nextId,
    draft: "",
    consent: false,
  });
  expect(chatAfterDeletion(state, nextId, () => nextId)).toBe(state);
});

test("restores chat and task drafts together after the webview is recreated", () => {
  const saved = {
    request: "Keep this task draft",
    criteria: "Preserve this criterion",
    chatDraft: "Unsent chat message",
    activeId,
    page: "settings" as const,
  };
  expect(restoreWorkbenchState(JSON.parse(JSON.stringify(saved)))).toEqual(
    saved,
  );
});

test("restores legacy task drafts and discards invalid chat navigation state", () => {
  expect(
    restoreWorkbenchState({
      request: "Existing task",
      criteria: "Existing criteria",
      chatDraft: 99,
      activeId: "invalid",
      page: "unknown",
    }),
  ).toEqual({
    request: "Existing task",
    criteria: "Existing criteria",
    chatDraft: "",
    activeId: undefined,
    page: "chat",
  });
});

test("only the matching saved exchange acknowledges a restored submitted draft", () => {
  const submittedId = crypto.randomUUID();
  const saved = restoreWorkbenchState({
    activeId,
    submittedId,
    chatDraft: "same text",
  });
  const history = {
    type: "assistantState" as const,
    configured: true,
    sessions: [
      {
        id: activeId,
        lastSendId: submittedId,
        title: "same text",
        messages: [],
      },
    ],
  };
  expect(acknowledgesDraft(activeId, saved.submittedId, history)).toBe(true);
  expect(acknowledgesDraft(activeId, undefined, history)).toBe(false);
  expect(acknowledgesDraft(activeId, crypto.randomUUID(), history)).toBe(false);
  expect(acknowledgesDraft(crypto.randomUUID(), submittedId, history)).toBe(
    false,
  );
  expect(
    acknowledgesDraft(activeId, submittedId, {
      ...history,
      completesSend: true,
      sendId: crypto.randomUUID(),
    }),
  ).toBe(false);
});
