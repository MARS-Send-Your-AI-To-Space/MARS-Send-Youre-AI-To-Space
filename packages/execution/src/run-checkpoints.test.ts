import { expect, spyOn, test } from "bun:test";
import { redactSecrets } from "@mars/contracts";
import { type CustomTool, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { runCheckpoints } from "./run-checkpoints";

function fixture(readHooks = false) {
  const manager = SessionManager.inMemory();
  const abort = new AbortController();
  const open = (ids?: string[]) =>
    runCheckpoints(
      manager,
      ids ? { steeringIds: ids, reviewedInterruption: false } : undefined,
      {
        readHooks,
        redactOutput: redactSecrets,
        abort: (error) => abort.abort(error),
        check: async () => abort.signal.throwIfAborted(),
      },
    );
  let calls = 0;
  const tool: CustomTool = {
    name: "mars_execute",
    label: "execute",
    description: "test command",
    parameters: {},
    async execute(_id, params) {
      calls++;
      if (typeof params === "object" && params !== null && "fail" in params)
        throw new Error("Host rejected command.");
      return { content: [{ type: "text", text: "Saved output" }] };
    },
  };
  const invoke = (
    session: ReturnType<typeof open>,
    id: string,
    params: Record<string, unknown>,
    name = tool.name,
  ) =>
    session
      .wrap({ ...tool, name })
      .execute(
        id,
        params,
        undefined,
        {} as Parameters<CustomTool["execute"]>[3],
      );
  return { manager, open, abort, invoke, tool, calls: () => calls };
}

test("receipt and recovery copies mask tool output without editing live results", async () => {
  const f = fixture();
  const session = f.open();
  session.begin();
  const text = "result: Bearer synthetic-canary";
  f.tool.execute = async () => ({ content: [{ type: "text", text }] });
  const result = await f.invoke(session, "cmd1", { argv: ["show"] });
  expect(result.content).toEqual([{ type: "text", text }]);
  f.open([]).begin();
  const journal = JSON.stringify(f.manager.getBranch());
  expect(journal).not.toContain("synthetic-canary");
  expect(journal).toContain("result: [redacted]");
});

test("receipts repair the pre-SDK-result gap once and survive a second crash", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  await f.invoke(first, "cmd1", { argv: ["publish"], flags: { a: 1, b: 2 } });
  const second = f.open([]);
  expect(second.begin()).toBeUndefined();
  const replay = await f.invoke(second, "cmd2", {
    flags: { b: 2, a: 1 },
    argv: ["publish"],
  });
  expect(replay.content).toEqual([
    { type: "text", text: expect.stringContaining("before interruption") },
  ]);
  const third = f.open([]);
  third.begin();
  await f.invoke(third, "cmd3", { argv: ["publish"], flags: { a: 1, b: 2 } });
  expect(f.calls()).toBe(1);
  const messages = f.manager.getBranch().filter((e) => e.type === "message");
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    message: {
      role: "toolResult",
      toolCallId: "cmd1",
      isError: false,
      content: [{ type: "text", text: "Saved output" }],
    },
  });
  await f.invoke(third, "cmd1", { argv: ["different"] });
  expect(f.calls()).toBe(2);
});

test("a new prompt may intentionally repeat a command, but a failed effect is never replayed after a crash", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  await f.invoke(first, "cmd1", { argv: ["cmd"] });
  first.end("completed");
  const next = f.open();
  next.begin();
  await f.invoke(next, "cmd2", { argv: ["cmd"] });
  await expect(f.invoke(next, "cmd3", { fail: true })).rejects.toThrow(
    "Host rejected",
  );
  const resumed = f.open([]);
  resumed.begin();
  await expect(f.invoke(resumed, "cmd4", { fail: true })).rejects.toThrow(
    "unknown",
  );
  expect(f.calls()).toBe(3);
});

test("a failed intent flush aborts before dispatch; stale steering cannot unlock an uncertain step", async () => {
  const f = fixture();
  const first = f.open(["earlier"]);
  first.begin();
  const flush = spyOn(f.manager, "flush").mockRejectedValueOnce(
    new Error("storage failed"),
  );
  try {
    await expect(
      f.invoke(first, "cmd1", { argv: ["publish"] }),
    ).rejects.toThrow("checkpoint persistence");
    expect(f.abort.signal.aborted).toBe(true);
    expect(f.calls()).toBe(0);
    expect(f.open(["earlier"]).begin()?.status).toBe("paused");
    expect(f.open(["later"]).begin()).toBeUndefined();
  } finally {
    flush.mockRestore();
  }
});

test("a resumed edit cannot make an old test run look like fresh evidence", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  const command = { argv: ["bun", "test"] };
  await f.invoke(first, "test", command);
  const resumed = f.open([]);
  resumed.begin();
  await f.invoke(resumed, "edit", { path: "lib.ts" }, "mars_edit");
  const replay = await f.invoke(resumed, "again", command);
  expect(replay.isError).toBe(true);
  expect(JSON.stringify(replay.content)).not.toContain("Saved output");
  expect(f.calls()).toBe(2);
});

test("new steering can restore a superseded write but cannot replay the current write", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  const original = { path: "a", content: "original" };
  const replacement = { path: "a", content: "replacement" };
  const other = { path: "b", content: "original" };
  await f.invoke(first, "1", original, "mars_write");
  await f.invoke(first, "2", other, "mars_write");
  await f.invoke(first, "3", replacement, "mars_write");
  const retry = f.open([]);
  retry.begin();
  await f.invoke(retry, "4", original, "mars_write");
  expect(f.calls()).toBe(3);
  const restore = f.open(["restore"]);
  restore.begin();
  await f.invoke(restore, "5", other, "mars_write");
  await f.invoke(restore, "6", replacement, "mars_write");
  expect(f.calls()).toBe(3);
  await f.invoke(restore, "7", original, "mars_write");
  expect(f.calls()).toBe(4);
  const restart = f.open(["restore"]);
  restart.begin();
  await f.invoke(restart, "8", original, "mars_write");
  expect(f.calls()).toBe(4);
});

test("a successful retry supersedes a failed write receipt during restoration", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  const original = { path: "a", content: "original" };
  const failure = spyOn(f.tool, "execute").mockRejectedValueOnce(
    new Error("write failed"),
  );
  try {
    await expect(f.invoke(first, "1", original, "mars_write")).rejects.toThrow(
      "write failed",
    );
  } finally {
    failure.mockRestore();
  }
  await f.invoke(first, "2", original, "mars_write");
  await f.invoke(first, "3", { path: "a", content: "changed" }, "mars_write");
  const restored = f.open(["restore"]);
  restored.begin();
  await f.invoke(restored, "4", original, "mars_write");
  expect(f.calls()).toBe(3);
});

test("only successful changes to the same file invalidate a steered write receipt", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  const original = { path: "a", content: "original" };
  await f.invoke(first, "1", original, "mars_write");
  await expect(
    f.invoke(first, "2", { path: "a", fail: true }, "mars_delete"),
  ).rejects.toThrow("Host rejected");
  const restore = f.open(["restore"]);
  restore.begin();
  await f.invoke(restore, "3", original, "mars_write");
  expect(f.calls()).toBe(2);
  await f.invoke(restore, "4", { path: "a" }, "mars_delete");
  await f.invoke(restore, "5", original, "mars_write");
  expect(f.calls()).toBe(4);
});

test("ordinary pause with a new instruction can repeat an earlier command", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  await f.invoke(first, "cmd1", { argv: ["build"] });
  first.end("paused");
  const next = f.open(["rebuild"]);
  next.begin();
  await f.invoke(next, "cmd2", { argv: ["build"] });
  expect(f.calls()).toBe(2);
});

test("only hooked reads and searches need replay protection", async () => {
  for (const hooks of [true, false]) {
    const f = fixture(hooks);
    const first = f.open();
    first.begin();
    await f.invoke(first, "read", { path: "a" }, "mars_read");
    await f.invoke(first, "grep", { pattern: "b" }, "mars_grep");
    const resumed = f.open([]);
    resumed.begin();
    await f.invoke(resumed, "read2", { path: "a" }, "mars_read");
    await f.invoke(resumed, "grep2", { pattern: "b" }, "mars_grep");
    expect(f.calls()).toBe(hooks ? 2 : 4);
  }
});

test("watch evidence is refreshed after resumed verification", async () => {
  const f = fixture();
  const first = f.open();
  first.begin();
  await f.invoke(first, "before", {}, "mars_watch_evidence");
  const resumed = f.open([]);
  resumed.begin();
  await f.invoke(resumed, "verify", { action: "run" }, "mars_verify");
  await f.invoke(resumed, "after", {}, "mars_watch_evidence");
  expect(f.calls()).toBe(3);
});

test("resuming allows verification lookups but does not repeat a run", async () => {
  const f = fixture();
  for (const session of [undefined, []]) {
    const current = f.open(session);
    current.begin();
    for (const action of ["run", "show", "checks"]) {
      await f.invoke(current, action, { action }, "mars_verify");
    }
  }
  expect(f.calls()).toBe(5);
});

test("invalid receipts cannot authorize another execution", () => {
  const f = fixture();
  f.open().begin();
  f.manager.appendCustomEntry("mars.receipt", { step: "missing", text: "ok" });
  expect(() => f.open()).toThrow("Invalid execution checkpoint");
});
