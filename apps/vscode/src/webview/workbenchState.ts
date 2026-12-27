import type { AssistantState } from "../assistantMessages";

// A hidden webview can miss completion; history acknowledges the same send.
export function acknowledgesDraft(
  activeId: string,
  submittedId: string | undefined,
  message: AssistantState,
): boolean {
  if (!submittedId) return false;
  if (message.completesSend) return message.sendId === submittedId;
  return Boolean(
    message.sessions?.some(
      (session) =>
        session.id === activeId && session.lastSendId === submittedId,
    ),
  );
}

export type WorkbenchPage = "chat" | "tasks" | "extensions" | "settings";

type ChatDraft = { activeId: string; draft: string; consent: boolean };

export function chatAfterDeletion(
  current: ChatDraft,
  deletedId: string,
  newId: () => string,
): ChatDraft {
  return current.activeId === deletedId
    ? { activeId: newId(), draft: "", consent: false }
    : current;
}

type WorkbenchDrafts = {
  request: string;
  criteria: string;
  chatDraft: string;
  submittedId?: string;
  activeId: string | undefined;
  page: WorkbenchPage;
};

export function restoreWorkbenchState(value: unknown): WorkbenchDrafts {
  const saved =
    value && typeof value === "object"
      ? (value as Partial<Record<keyof WorkbenchDrafts, unknown>>)
      : {};
  return {
    request: typeof saved.request === "string" ? saved.request : "",
    criteria: typeof saved.criteria === "string" ? saved.criteria : "",
    chatDraft:
      typeof saved.chatDraft === "string" ? saved.chatDraft.slice(0, 8000) : "",
    ...(typeof saved.submittedId === "string" && {
      submittedId: saved.submittedId,
    }),
    activeId:
      typeof saved.activeId === "string" &&
      /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(saved.activeId)
        ? saved.activeId
        : undefined,
    page:
      saved.page === "tasks" ||
      saved.page === "extensions" ||
      saved.page === "settings"
        ? saved.page
        : "chat",
  };
}
