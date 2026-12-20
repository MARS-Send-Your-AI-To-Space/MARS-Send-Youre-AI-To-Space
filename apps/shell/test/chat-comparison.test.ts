import { expect, test } from "bun:test";
import { actionText } from "../src/gen-ui/useGenUIActions";
import {
  compareMessages,
  initialPair,
  submittedFields,
} from "../src/renderer/chat-comparison";

test("prefers recorded forks and falls back to the current chat without title matching", () => {
  const chat = { id: "a", title: "Same", messages: [] };
  const history = [
    chat,
    { ...chat, id: "b", forkedFrom: "c" },
    { ...chat, id: "c" },
  ];
  expect(initialPair(history)).toEqual([2, 1]);
  expect(initialPair(history, "b")).toEqual([2, 1]);
  expect(initialPair(history, "a")).toEqual([0, 1]);
  expect(initialPair(history.slice(0, 2), "b")).toEqual([1, 0]);
});

const user = (content: string) => ({ role: "user" as const, content });
const reply = (content: string) => ({ role: "assistant" as const, content });

test("identical, empty and one-sided transcripts", () => {
  expect(compareMessages([], [])).toEqual([]);
  const chat = [user("hello"), reply("ok")];
  expect(
    compareMessages(chat, structuredClone(chat)).every((r) => r.same),
  ).toBe(true);
  expect(compareMessages([], chat)).toEqual(
    chat.map((right) => ({ left: undefined, right, same: false })),
  );
  expect(compareMessages(chat, [])).toEqual(
    chat.map((left) => ({ left, right: undefined, same: false })),
  );
});

test("aligns inserted turns and edits without losing either transcript", () => {
  const a = [user("run"), reply("ok"), user("again"), reply("done")];
  const b = [
    user("run"),
    reply("ok"),
    user("wait"),
    reply("ok"),
    user("again"),
    reply("done!"),
  ];
  const before = structuredClone([a, b]);
  const rows = compareMessages(a, b);
  expect(rows.map((row) => row.same)).toEqual([
    true,
    true,
    false,
    false,
    true,
    false,
  ]);
  expect(rows.map((row) => row.left).filter(Boolean)).toEqual(a);
  expect(rows.map((row) => row.right).filter(Boolean)).toEqual(b);
  expect([a, b]).toEqual(before);
});

test("an inserted turn repeating the old answer doesn't displace the prompt", () => {
  const original = [user("run"), reply("ok")];
  const edited = [user("wait"), reply("ok"), user("run"), reply("done")];
  for (const [a, b] of [
    [original, edited],
    [edited, original],
  ] as const) {
    const rows = compareMessages(a, b);
    expect(rows[2]).toEqual({
      left: user("run"),
      right: user("run"),
      same: true,
    });
    expect(rows[3]).toEqual({ left: a.at(-1), right: b.at(-1), same: false });
  }
});

test("form details distinguish values and preserve field types", () => {
  const fields = (region: string) =>
    submittedFields({
      messageIndex: 0,
      action: {
        event: "submit",
        componentId: "config",
        payload: { values: { region, count: 2, enabled: false } },
      },
    });
  expect(fields("east")).toEqual([
    "count: 2",
    "enabled: false",
    'region: "east"',
  ]);
  expect(fields("west")).not.toEqual(fields("east"));
});

test("role and card actions are part of message identity", () => {
  const choice = (id: string, messageIndex = 0) => {
    const interaction = {
      messageIndex,
      action: {
        event: "choose" as const,
        componentId: "choices",
        payload: { id },
      },
    };
    return { ...user(actionText(interaction)), interaction };
  };
  expect(compareMessages([user("same")], [reply("same")])).toHaveLength(2);
  const chat = [reply("card"), choice("a")];
  expect(compareMessages(chat, [reply("card"), choice("b")]).at(-1)?.same).toBe(
    false,
  );
  expect(compareMessages(chat, chat).at(-1)?.same).toBe(true);
  const shifted = [reply("hello"), user("more"), reply("card"), choice("a", 2)];
  expect(compareMessages(chat, shifted).map((r) => r.same)).toEqual([
    false,
    false,
    true,
    true,
  ]);
  const repeated = [reply("card"), user("again"), reply("card")];
  expect(
    compareMessages(
      [...repeated, choice("a")],
      [...repeated, choice("a", 2)],
    ).at(-1)?.same,
  ).toBe(false);
});

test("finds the first difference at the saved message limit", () => {
  const a = Array.from({ length: 100 }, (_, i) => user(String(i)));
  const b = [...a.slice(0, 99), user("99 ")];
  expect(compareMessages(a, b).findIndex((row) => !row.same)).toBe(99);
});
