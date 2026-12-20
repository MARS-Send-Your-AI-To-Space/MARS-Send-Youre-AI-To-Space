import {
  MAX_CONTEXT_AGENTS,
  type RequestContext,
  type Task,
  type WorkbenchAgent,
  WorkbenchAgentSchema,
} from "@mars/contracts";
import type {
  FrozenCollaboration,
  WorkbenchCollaboration,
} from "./collaboration-context";

/** Members excludes the authenticated coordinator and lists parents before children. */
export async function agentsForDisplay(
  context: RequestContext,
  task: Task,
  collaboration: WorkbenchCollaboration,
  frozen: FrozenCollaboration,
  clean: (value: string) => string,
): Promise<WorkbenchAgent[]> {
  const { capability, room_id } = frozen;
  if (capability.room_id !== room_id) return [];
  const room = await collaboration.host.inspectRoom(context, room_id);
  if (room.task_id !== task.task_id || room.room_id !== room_id) return [];

  const agents: WorkbenchAgent[] = [];
  const seen = new Set<string>();
  function add(agent: WorkbenchAgent) {
    const parsed = WorkbenchAgentSchema.safeParse(agent);
    if (
      !parsed.success ||
      seen.has(agent.id) ||
      clean(agent.id) !== agent.id ||
      clean(agent.role) !== agent.role ||
      agent.id === capability.token ||
      agent.role === capability.token
    )
      return;
    seen.add(agent.id);
    agents.push(parsed.data);
  }
  add({
    id: capability.agent_id,
    role: "coordinator",
    parent_id: null,
    status: task.status,
  });
  if (!agents.length) return [];
  let cursor: string | null = null;
  let remaining = MAX_CONTEXT_AGENTS - 1;
  do {
    const limit = Math.min(remaining, room.limits.page_limit);
    const page = await collaboration.agents.members(context, capability, {
      limit,
      ...(cursor ? { cursor } : {}),
    });
    for (const member of page.members.slice(0, limit)) {
      if (!member.parent_agent_id || !seen.has(member.parent_agent_id))
        continue;
      add({
        id: member.agent_id,
        parent_id: member.parent_agent_id,
        role: member.role_label,
        status: member.status,
      });
    }
    remaining -= limit;
    cursor = page.next_cursor;
  } while (cursor && remaining > 0);
  return agents;
}

/** Redact decoded values, never serialized JSON whose escape syntax may match a secret. */
export function redactMemoryForDisplay(
  text: string,
  publicText: (value: string) => string,
): string | null {
  if (!text) return "";
  try {
    const output = JSON.stringify(JSON.parse(text), (_key, value: unknown) =>
      typeof value === "string" ? publicText(value) : value,
    );
    return output.length <= 16_384 ? output : null;
  } catch {
    return null;
  }
}
