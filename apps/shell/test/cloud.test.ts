import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskSchema } from "@mars/contracts";
import fixture from "../fixtures/workbench.json";
import { openAccounts } from "../src/main/accounts";
import { createAssistant } from "../src/main/assistant";
import {
  mergeHistory,
  readHistory,
  saveTurn,
} from "../src/main/assistant-history";
import { openCloud, serializeSnapshot } from "../src/main/cloud";
import { cloudOrigin } from "../src/main/cloud-config";
import type { AssistantSession } from "../src/shared/assistant";

const turn = (content: string): AssistantSession["messages"] => [
  { role: "user", content },
  { role: "assistant", content: "Answer" },
];
test("offline forks are preserved once and stale sends cannot replace a different branch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-merge-"));
  try {
    const path = join(dir, "chats.sqlite");
    const chat = { id: randomUUID(), title: "Test", messages: turn("A") };
    const remote = { ...chat, messages: turn("B") };
    await saveTurn(path, chat, 0);
    const first = await mergeHistory(path, [remote]);
    expect(first.forks).toEqual([
      {
        from: chat.id,
        to: first.chats.find((c) => c.id !== chat.id)?.id ?? "",
      },
    ]);
    const { chats: merged, forks } = await mergeHistory(path, [remote]);
    expect(forks).toEqual([]);
    expect(merged.length).toBe(2);
    expect(merged.map((c) => c.messages[0]?.content).sort()).toEqual([
      "A",
      "B",
    ]);
    expect(
      await saveTurn(
        path,
        { ...chat, messages: [...chat.messages, ...turn("C")] },
        2,
      ),
    ).toBeNull();
    await expect(
      mergeHistory(
        path,
        Array.from({ length: 49 }, () => ({ ...chat, id: randomUUID() })),
      ),
    ).rejects.toThrow();
    expect(await readHistory(path)).toHaveLength(2);
    await mergeHistory(
      path,
      Array.from({ length: 48 }, () => ({ ...chat, id: randomUUID() })),
    );
    expect(await saveTurn(path, { ...chat, id: randomUUID() }, 0)).toHaveLength(
      51,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two offline devices converge on both branches of one chat after a revision conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-reconnect-"));
  const user = { id: randomUUID(), email: "fixture@example.test" };
  const chat: AssistantSession = {
    id: randomUUID(),
    title: "Shared",
    messages: turn("First"),
  };
  let payload = { version: 1, chats: [chat], tasks: [] };
  let revision = 1;
  let offline = false;
  let staleRead = false;
  let conflicts = 0;
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (offline) return new Response(null, { status: 503 });
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/auth/v1/otp") return Response.json({});
      if (pathname === "/auth/v1/verify")
        return Response.json({
          user,
          access_token: "test-access",
          refresh_token: "test-refresh",
          expires_in: 3600,
        });
      if (pathname === "/rest/v1/mars_sessions") {
        if (staleRead) {
          staleRead = false;
          return Response.json([]);
        }
        if (searchParams.get("revision") === `neq.${revision}`)
          return Response.json([]);
        return Response.json([{ revision, payload }]);
      }
      if (pathname === "/rest/v1/rpc/mars_save") {
        const { expected, snapshot } = (await req.json()) as {
          expected: number;
          snapshot: typeof payload;
        };
        if (expected !== revision) {
          conflicts++;
          return Response.json(false);
        }
        payload = snapshot;
        revision++;
        return Response.json(true);
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    async function device(name: string) {
      const directory = join(root, name);
      const workspace = createHash("sha256").update(name).digest("hex");
      const path = join(directory, "assistant-history", `${workspace}.sqlite`);
      const cloud = await openCloud({
        directory,
        origin: gateway.url.origin,
        publishableKey: "test",
        workspace: () => ({ workspace: name }),
        tasks: async () => [],
      });
      await cloud({ action: "email", email: user.email });
      await cloud({ action: "verify", workspace, code: "123456" });
      expect(await readHistory(path)).toEqual([chat]);
      return { path, sync: () => cloud({ action: "sync" }) };
    }
    const a = await device("a");
    const b = await device("b");
    offline = true;
    const left = { ...chat, messages: [...chat.messages, ...turn("Left")] };
    const right = { ...chat, messages: [...chat.messages, ...turn("Right")] };
    await saveTurn(a.path, left, chat.messages.length);
    await saveTurn(b.path, right, chat.messages.length);
    expect((await a.sync()).message).toContain("retry");
    expect((await b.sync()).message).toContain("retry");
    expect(await readHistory(a.path)).toEqual([left]);
    expect(await readHistory(b.path)).toEqual([right]);

    offline = false;
    expect((await a.sync()).message).toContain("Synced");
    // Simulate B's read completing just before A's save, without timing a race.
    staleRead = true;
    const result = await b.sync();
    expect(result.message).toContain("Synced");
    expect(conflicts).toBe(1);
    const fork = result.forks?.[0]?.to;
    if (!fork) throw new Error("Missing offline branch");
    expect(fork).not.toBe(chat.id);
    expect(result.forks).toEqual([{ from: chat.id, to: fork }]);
    const byId = (x: AssistantSession, y: AssistantSession) =>
      x.id.localeCompare(y.id);
    const expected = [
      left,
      { ...right, id: fork, title: "Offline copy · Shared" },
    ].sort(byId);
    expect(payload.chats).toEqual(expected);
    expect(revision).toBe(3);
    for (const client of [a, b, a, b]) {
      const state = await client.sync();
      expect(state.message).toContain("Synced");
      expect(state.forks).toEqual([]);
      const history = await readHistory(client.path);
      // Match the v1 wire fields. Fork provenance belongs only to the device
      // that detected the conflict and isn't part of the synced transcript.
      const synced = history.map(({ id, title, messages }) => ({
        id,
        title,
        messages,
      }));
      expect(synced.sort(byId)).toEqual(expected);
    }
    expect(revision).toBe(3);
  } finally {
    gateway.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("a remote continuation preserves the original local prefix", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-prefix-"));
  try {
    const path = join(dir, "chats.sqlite");
    const chat = { id: randomUUID(), title: "Test", messages: turn("A\0B") };
    await saveTurn(path, chat, 0);
    const remote = { ...chat, messages: [...turn("A�B"), ...turn("C")] };
    await mergeHistory(path, [remote]);
    expect(await readHistory(path)).toEqual([
      { ...chat, messages: [...chat.messages, ...turn("C")] },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cloud configuration fails closed, and a local username alone never syncs", async () => {
  expect(cloudOrigin("https://demo.supabase.co/")).toBe(
    "https://demo.supabase.co",
  );
  for (const value of [
    "http://example.org",
    "https://name@example.org",
    "https://example.org/path",
    undefined,
  ])
    expect(cloudOrigin(value)).toBeUndefined();
  const dir = await mkdtemp(join(tmpdir(), "mars-off-"));
  try {
    let called = false;
    const cloud = await openCloud({
      directory: dir,
      origin: "https://example.invalid",
      publishableKey: "test",
      workspace: () => ({ workspace: "local" }),
      tasks: async () => {
        called = true;
        return [];
      },
    });
    for (const action of [
      "status",
      "sync",
      "verify",
      "deleteHistory",
      "resume",
    ])
      expect((await cloud({ action })).phase).toBe("off");
    expect(called).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removal needs current-project confirmation; a lost reply or a stale resume never restarts uploads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-remove-"));
  const user = { id: randomUUID(), email: "fixture@example.test" };
  let project = "local";
  const workspace = createHash("sha256").update(project).digest("hex");
  const path = join(directory, "assistant-history", workspace + ".sqlite");
  const chat = { id: randomUUID(), title: "Keep locally", messages: turn("A") };
  let generation = 0;
  let supported = false;
  let uploads = 0;
  let deletions = 0;
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/auth/v1/otp") return Response.json({});
      if (pathname === "/auth/v1/verify")
        return Response.json({
          user,
          access_token: "fixture",
          refresh_token: "fixture",
          expires_in: 3600,
        });
      if (req.headers.get("authorization") !== "Bearer fixture")
        return new Response(null, { status: 401 });
      if (pathname === "/rest/v1/mars_sessions") {
        if (searchParams.get("select") === "generation")
          return supported
            ? Response.json([{ generation }])
            : new Response(null, { status: 400 });
        return Response.json([
          {
            revision: generation + 1,
            ...(supported ? { generation } : {}),
            payload: generation
              ? null
              : { version: 1, chats: [chat], tasks: [] },
          },
        ]);
      }
      if (pathname === "/rest/v1/rpc/mars_delete_history") {
        deletions++;
        generation++;
        return deletions === 1
          ? new Response(null, { status: 503 })
          : Response.json(true);
      }
      if (pathname === "/rest/v1/rpc/mars_save") {
        uploads++;
        const body = (await req.json()) as { expected_generation: number };
        return Response.json(body.expected_generation === generation);
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const prompts: string[] = [];
    let approve = () => false;
    const open = () =>
      openCloud({
        directory,
        origin: gateway.url.origin,
        publishableKey: "test",
        workspace: () => ({ workspace: project }),
        tasks: async () => [],
        confirmHistory: async (action, email, source) => {
          prompts.push(action);
          return email === user.email && source === "local" && approve();
        },
      });
    let cloud = await open();
    const signIn = async () => {
      await cloud({ action: "email", email: user.email });
      return cloud({ action: "verify", code: "123456", workspace });
    };
    const remove = () => cloud({ action: "deleteHistory" });
    expect((await signIn()).message).toContain("Synced");
    expect((await remove()).message).toContain("needs an update");
    supported = true;
    await cloud({ action: "deleteHistory", owner: user.id });
    expect(prompts).toEqual([]);
    expect((await remove()).message).toContain("cancelled");
    approve = () => {
      project = "switched";
      return true;
    };
    expect((await remove()).phase).toBe("other");
    expect((await remove()).phase).toBe("other");
    expect(prompts).toEqual(["deleteHistory", "deleteHistory"]);
    expect(deletions).toBe(0);
    project = "local";
    approve = () => true;
    const uncertain = await remove();
    expect(uncertain.phase).toBe("paused");
    expect(uncertain.message).toContain("Could not confirm");
    expect(deletions).toBe(1);
    await cloud({ action: "disconnect" });
    cloud = await open();
    expect((await signIn()).phase).toBe("paused");
    expect((await cloud({ action: "sync" })).phase).toBe("paused");
    approve = () => false;
    expect((await cloud({ action: "resume" })).phase).toBe("paused");
    approve = () => {
      generation++; // Another removal while the dialog is open.
      return true;
    };
    expect((await cloud({ action: "resume" })).phase).toBe("paused");
    expect(prompts.slice(-2)).toEqual(["resume", "resume"]);
    expect(uploads).toBe(0);
    expect(await readHistory(path)).toEqual([chat]);
    approve = () => true;
    expect((await remove()).message).toContain("Cloud copy removed");
    expect((await cloud({ action: "sync" })).phase).toBe("paused");
    expect(uploads).toBe(0);
    expect((await cloud({ action: "resume" })).message).toContain("Synced");
    expect(uploads).toBe(1);
  } finally {
    gateway.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test.if(process.env.MARS_TEST_CLOUD === "1")(
  "email OTP, two installs, isolated accounts, offline deletion, resume and concurrent writes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-cloud-"));
    // Stand in only for the hosted gateway. Auth, SMTP, REST and PostgreSQL are real.
    let offline = false;
    let beforeSave: (() => Promise<void>) | undefined;
    let saves = 0;
    const gateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (offline) return new Response(null, { status: 503 });
        const { pathname, search } = new URL(req.url);
        const auth = pathname.startsWith("/auth/v1/");
        const headers = new Headers(req.headers);
        headers.delete("host");
        headers.delete("content-length");
        const body = await req.text();
        if (body.includes("device-only") || body.includes(root))
          return new Response(null, { status: 400 });
        if (pathname === "/rest/v1/rpc/mars_save") {
          saves++;
          const run = beforeSave;
          beforeSave = undefined;
          await run?.();
        }
        return fetch(
          "http://127.0.0.1:" +
            (auth ? "19426" : "19427") +
            pathname.slice(8) +
            search,
          { headers, method: req.method, ...(body ? { body } : {}) },
        );
      },
    });
    try {
      const id = randomUUID();
      const email = id + "@example.test";
      const used = new Set<string>();
      async function install(name: string) {
        const dir = await mkdtemp(join(root, name));
        const account = await (await openAccounts(dir)).submit({
          action: "create",
          name: "SameLocalName",
          password: "device-only password",
        });
        if (typeof account === "string") throw new Error(account);
        let project = join(dir, "project");
        const workspace = createHash("sha256").update(project).digest("hex");
        const directory = join(account.directory, "assistant-history");
        const assistant = createAssistant({
          directory,
          context: () => ({ workspace: project, key: "device-only key" }),
          complete: async () => "Answer",
        });
        const keyring = new Map<string, string>();
        const options = {
          directory: dir,
          origin: gateway.url.origin,
          publishableKey: "test",
          workspace: () => ({ workspace: project }),
          confirmHistory: async (
            _action: string,
            address: string,
            source: string,
          ) => address === email && source === project,
          tasks: async () =>
            name === "first"
              ? [
                  {
                    ...TaskSchema.parse(fixture.tasks[0]),
                    request: "Synthetic request",
                    title: "Synthetic task",
                  },
                ]
              : [],
          cipher: {
            encryptString: (s: string) => {
              const handle = randomUUID();
              keyring.set(handle, s);
              return Buffer.from(handle);
            },
            decryptString: (b: Buffer) => keyring.get(b.toString()) ?? "",
          },
        };
        let cloud = await openCloud(options);
        return {
          async signIn(address: string) {
            const sent = await cloud({ action: "email", email: address });
            expect(sent.phase).toBe("code");
            for (let i = 0; i < 50; i++) {
              const inbox = (await (
                await fetch("http://127.0.0.1:19425/api/v1/messages")
              ).json()) as {
                messages: {
                  ID: string;
                  To: { Address: string }[];
                  Snippet: string;
                }[];
              };
              const mail = inbox.messages.find(
                (m) => m.To[0]?.Address === address && !used.has(m.ID),
              );
              const code = mail?.Snippet.match(/Your code: (\d+)/)?.[1];
              if (mail && code) {
                used.add(mail.ID);
                return cloud({ action: "verify", workspace, code });
              }
              await Bun.sleep(100);
            }
            throw new Error("No OTP received");
          },
          sync: () => cloud({ action: "sync" }),
          remove: () => cloud({ action: "deleteHistory" }),
          resume: () => cloud({ action: "resume" }),
          disconnect: () => cloud({ action: "disconnect" }),
          restart: async () => {
            cloud = await openCloud(options);
          },
          switch: () => {
            project += "2";
          },
          send: async (text: string, seenMessages = 0, chatId = id) => {
            expect(
              (
                await assistant.call({
                  action: "send",
                  workspace,
                  id: chatId,
                  text,
                  seenMessages,
                  consent: true,
                })
              ).ok,
            ).toBe(true);
          },
          history: () => readHistory(join(directory, workspace + ".sqlite")),
          binding: () => readFile(join(dir, "cloud-account.json"), "utf8"),
        };
      }
      const [a, b, c] = await Promise.all([
        install("first"),
        install("second"),
        install("third"),
      ]);
      await a.send("First");
      expect((await a.signIn(email)).message).toContain("Synced");
      await Bun.sleep(1100);
      expect((await b.signIn(email)).tasks?.[0]?.request).toBe(
        "Synthetic request",
      );
      expect((await b.history())[0]?.messages).toEqual(turn("First"));
      await b.send("Second", 2);
      await b.sync();
      await a.restart();
      expect((await a.sync()).message).toContain("Synced");
      expect((await a.history())[0]?.messages).toHaveLength(4);
      const unrelated = "other-" + email;
      expect((await c.signIn(unrelated)).tasks).toEqual([]);
      expect(await c.history()).toHaveLength(0);
      await c.send("Separate");
      await c.sync();
      offline = true;
      await a.send("Offline", 0, randomUUID());
      expect((await a.sync()).message).toContain("retry");
      offline = false;
      await b.send("Parallel", 0, randomUUID());
      await Promise.all([a.sync(), b.sync()]);
      await a.sync();
      await b.sync();
      expect(await a.history()).toHaveLength(3);
      expect(await b.history()).toHaveLength(3);
      await c.sync();
      expect(await c.history()).toHaveLength(1);

      // A is offline until B has both deleted and explicitly resumed.
      await a.send("Not uploaded", 0, randomUUID());
      const local = await a.history();
      const shared = await b.history();
      const removed = await b.remove();
      expect(removed.phase).toBe("paused");
      expect(removed.message).toContain("Cloud copy removed");
      expect(removed.tasks).toBeUndefined();
      expect(await b.history()).toEqual(shared);
      await b.restart();
      expect((await b.sync()).phase).toBe("paused");
      expect((await b.resume()).tasks).toEqual([]);
      await b.restart();
      expect((await b.sync()).message).toContain("Synced");
      const afterResume = saves;
      await a.restart();
      expect((await a.sync()).phase).toBe("paused");
      expect(saves).toBe(afterResume);
      expect(await a.history()).toEqual(local);
      expect((await b.sync()).tasks).toEqual([]);
      expect(await b.history()).toEqual(shared);
      expect((await a.resume()).message).toContain("Synced");
      expect((await b.sync()).tasks?.[0]?.request).toBe("Synthetic request");

      // An already prepared upload must lose to a deletion and not retry stale data.
      await b.send("In flight", 0, randomUUID());
      const beforeRace = saves;
      beforeSave = async () => {
        expect((await a.remove()).message).toContain("Cloud copy removed");
      };
      expect((await b.sync()).phase).toBe("paused");
      expect(saves).toBe(beforeRace + 1);
      expect(await b.history()).toHaveLength(5);
      expect((await c.sync()).message).toContain("Synced");
      expect(await c.history()).toHaveLength(1);
      expect((await a.disconnect()).phase).toBe("off");
      expect(await a.binding()).not.toContain("encrypted");
      await a.restart();
      expect((await a.sync()).phase).toBe("off");
      await Bun.sleep(1100);
      expect((await a.signIn(unrelated)).message).toContain("another identity");
      b.switch();
      expect((await b.sync()).phase).toBe("other");
    } finally {
      gateway.stop(true);
      await rm(root, { force: true, recursive: true });
    }
  },
  30000,
);

test("check session fields before JSON escaping changes a line boundary", () => {
  const key = "sk-" + "x".repeat(28);
  const task = {
    id: "f".repeat(64),
    title: "Test",
    request: "example\n" + key,
    status: "pending",
    revision: 1,
  };
  expect(() =>
    serializeSnapshot({ version: 1, chats: [], tasks: [task] }),
  ).toThrow("provider key");
});

test("a split emoji in a title does not poison the cloud JSONB snapshot", () => {
  const chat = {
    id: randomUUID(),
    title: ("a".repeat(79) + "🌎").slice(0, 80),
    messages: turn("🌎"),
  };
  const text = serializeSnapshot({ version: 1, chats: [chat], tasks: [] });
  expect(JSON.parse(text).chats[0].title).toBe("a".repeat(79) + "�");
  expect(text).toContain("🌎");
});
