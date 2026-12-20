import { randomUUID } from "node:crypto";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type AssistantSession,
  AssistantSessionSchema,
} from "../shared/assistant";

export const LOCAL_CHAT_LIMIT = 100;

const schema =
  "CREATE TABLE IF NOT EXISTS chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)";

function list(db: DatabaseSync): AssistantSession[] {
  return db
    .prepare("SELECT data FROM chats ORDER BY seq DESC")
    .all()
    .map((row) => AssistantSessionSchema.parse(JSON.parse(String(row.data))));
}

export async function readHistory(path: string): Promise<AssistantSession[]> {
  try {
    await (await open(path, "r")).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // A read can require a write to roll back a hot journal after a crash.
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000");
    // A second instance may have just created the database for its first send.
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chats'",
        )
        .get()
    )
      return [];
    return list(db);
  } finally {
    db.close();
  }
}

// Only the merge that creates a copy can establish its link. Neither a
// subsequent turn nor a replacement from the cloud can change it.
function keepLocalParent(
  { forkedFrom: _, ...chat }: AssistantSession,
  previous?: AssistantSession,
): AssistantSession {
  return previous?.forkedFrom
    ? { ...chat, forkedFrom: previous.forkedFrom }
    : chat;
}

/** Commit one complete turn only if its input history is still current. */
export async function saveTurn(
  path: string,
  updated: AssistantSession,
  previousLength: number,
  signal?: AbortSignal,
) {
  return writeHistory(path, signal, (db, fresh) => {
    const previous = fresh.find((chat) => chat.id === updated.id);
    if (
      (previous?.messages.length ?? 0) !== previousLength ||
      (previous &&
        JSON.stringify(previous.messages) !==
          JSON.stringify(updated.messages.slice(0, previousLength))) ||
      (!previous && fresh.length >= LOCAL_CHAT_LIMIT)
    ) {
      return null;
    }
    const saved = keepLocalParent(updated, previous);
    db.prepare("INSERT OR REPLACE INTO chats (id, data) VALUES (?, ?)").run(
      saved.id,
      JSON.stringify(saved),
    );
    return [saved, ...fresh.filter((chat) => chat.id !== saved.id)];
  });
}

async function writeHistory<T>(
  path: string,
  signal: AbortSignal | undefined,
  apply: (db: DatabaseSync, fresh: AssistantSession[]) => T,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  await (await open(path, "a", 0o600)).close();
  signal?.throwIfAborted();
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; BEGIN IMMEDIATE");
    db.exec(schema);
    const result = apply(db, list(db));
    if (result) db.exec("COMMIT");
    return result;
  } finally {
    db.close(); // also rolls back an uncommitted transaction
  }
}

export function cloudText(text: string) {
  return text.replaceAll("\0", "�").replace(/[\uD800-\uDFFF]/gu, "�");
}
function prefix(chat: AssistantSession, length: number) {
  return JSON.stringify(
    chat.messages.slice(0, length),
    (_key, value: unknown) =>
      typeof value === "string" ? cloudText(value) : value,
  );
}

// Turns are append-only. Keep the longer prefix, or preserve both offline branches.
export function mergeHistory(
  path: string,
  incoming: AssistantSession[],
  signal?: AbortSignal,
) {
  return writeHistory(path, signal, (db, local) => {
    const forks: { from: string; to: string }[] = [];
    const merged = new Map(local.map((chat) => [chat.id, chat]));
    const put = (chat: AssistantSession) => {
      merged.set(chat.id, chat);
      db.prepare("INSERT OR REPLACE INTO chats (id, data) VALUES (?, ?)").run(
        chat.id,
        JSON.stringify(chat),
      );
    };
    for (const remote of incoming) {
      const here = merged.get(remote.id);
      if (here) {
        const common = Math.min(here.messages.length, remote.messages.length);
        if (prefix(here, common) !== prefix(remote, common)) {
          const id = randomUUID();
          forks.push({ from: here.id, to: id });
          put({
            ...here,
            id,
            forkedFrom: here.id,
            title: ("Offline copy · " + here.title).slice(0, 100),
          });
        } else {
          if (common < remote.messages.length) {
            put({
              ...here,
              messages: [...here.messages, ...remote.messages.slice(common)],
            });
          }
          continue;
        }
      }
      put(keepLocalParent(remote, here));
    }
    if (merged.size > 50) throw new RangeError("Chat limit");
    return { chats: [...merged.values()], forks };
  });
}
