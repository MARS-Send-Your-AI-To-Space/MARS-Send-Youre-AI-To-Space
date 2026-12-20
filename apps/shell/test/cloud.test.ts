import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskSchema } from "@mars/contracts";
import fixture from "../fixtures/workbench.json";
import { findComponent } from "../src/gen-ui/parser";
import { actionText } from "../src/gen-ui/useGenUIActions";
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

// Seed pre-redaction bytes, bypassing any present-day save/read filters.
function seedLegacyHistory(path: string, chat: AssistantSession) {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE chats (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, data TEXT NOT NULL)",
    );
    db.prepare("INSERT INTO chats (id, data) VALUES (?, ?)").run(
      chat.id,
      JSON.stringify(chat),
    );
  } finally {
    db.close();
  }
}

function storedChats(path: string): AssistantSession[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT data FROM chats")
      .all()
      .map((row) => JSON.parse(String(row.data)));
  } finally {
    db.close();
  }
}

test("sync scrubs legacy SQLite chats on every save without forking or rewriting the local prefix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-legacy-"));
  const workspace = createHash("sha256").update("project").digest("hex");
  const folder = join(directory, "assistant-history");
  const path = join(folder, workspace + ".sqlite");
  const user = { id: randomUUID(), email: "fixture@example.test" };
  const configured = "opaque-canary";
  const card =
    '<gen-ui name="DiffViewer" id="settings">{"diff":"+password:\\n+  one_time_code: 31415926\\n+max_connections: 100","file":"settings.yml"}</gen-ui>';
  const codes = [
    "password:",
    "  one_time_code: 31415926",
    "  max_connections: 100",
    "verification code: 31415926",
    "one time pass code: 31415926",
  ].join("\n");
  const cookieSettings =
    "+Cookie:\n+  \n+  SameSite: Lax\n+  Secure: true\n+  HttpOnly: true";
  const scriptWords = [
    String.raw`\"first\$ inert-placeholder\"`,
    String.raw`\"first inert-placeholder\"`,
    String.raw`first\" second inert-placeholder\"`,
    String.raw`first\\\"inert-placeholder`,
    String.raw`\"first\\\" inert-placeholder\"`,
  ];
  const shellExample = [
    "~~~sh",
    'PASSWORD=first"part; inert-placeholder"',
    "export DB_PASSWORD='first'inert-placeholder",
    "cat > .env <<'EOF'",
    "PASSWORD=first inert-placeholder",
    "EOF",
    'echo "export PASSWORD=inert-placeholder" > .env && echo done',
    "PASSWORD=$(printf inert-placeholder); echo done",
    ...scriptWords.map(
      (word) => `bash -c "export PASSWORD=${word} && echo done"`,
    ),
    "sudo bash -c 'export PASSWORD=inert-placeholder && echo done'",
    "env bash -c 'export PASSWORD=inert-placeholder && echo done'",
    "bash -c 'echo hi # PASSWORD=inert-placeholder' && echo next",
    "sudo bash -c 'echo hi # ok' && PASSWORD=inert-placeholder echo next",
    "sudo bash -c 'echo hi # ok' <<EOF",
    "PASSWORD=first inert-placeholder",
    "EOF",
    "bash -c 'echo PASSWORD=first inert-placeholder'",
    'echo "<<EOF"',
    "bash -c 'cat <<EOF",
    "PASSWORD=first inert-placeholder",
    "EOF'",
    "PASSWORD=inert-placeholder && echo last",
    'echo "export PASSWORD="first"inert-placeholder" && echo done',
    "~~~",
    "Keep this instruction.",
    ...scriptWords.map(
      (word) => `bash -c "export PASSWORD=${word} && echo done"`,
    ),
  ].join("\n");
  const mixed =
    "API_TOKEN=\n\npassword: inert-placeholder\nTOKEN:\r\n\r\n  API key = inert-placeholder";
  let privateValues = [configured];
  const keep = "API key: not required";
  const interaction = {
    messageIndex: 1,
    action: {
      componentId: "example",
      event: "submit" as const,
      payload: { values: { keep, password: "form-canary" } },
    },
  };
  const local: AssistantSession = {
    id: randomUUID(),
    title: "token=title-canary",
    messages: [
      { role: "user", content: "Keep this\ntoken=old-canary\n" + mixed },
      {
        role: "assistant",
        content:
          'Authorization: Bearer reply-canary\nPassword:\n "token=first inert-placeholder"',
      },
      { role: "user", content: actionText(interaction), interaction },
      { role: "assistant", content: "Result: " + configured },
      { role: "user", content: cookieSettings },
      { role: "assistant", content: shellExample },
      { role: "user", content: codes },
      {
        role: "assistant",
        content: '{"mfa_code":31415926,"count":27,"otp":null}',
      },
      { role: "user", content: "Review this diff." },
      { role: "assistant", content: card },
    ],
  };
  let revision = 0;
  let chats: AssistantSession[] = [];
  const writes: string[] = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === "/auth/v1/otp") return Response.json({});
      if (pathname === "/auth/v1/verify")
        return Response.json({
          user,
          access_token: "access",
          refresh_token: "refresh",
          expires_in: 3600,
        });
      if (pathname === "/rest/v1/mars_sessions")
        return Response.json(
          !revision || searchParams.get("revision") === `neq.${revision}`
            ? []
            : [{ revision, payload: { version: 1, chats, tasks: [] } }],
        );
      if (pathname === "/rest/v1/rpc/mars_save") {
        const body = await req.text();
        writes.push(body);
        if (writes.length === 1) {
          // Another device won the race with an unredacted v1 snapshot.
          chats = [local];
          revision++;
          return Response.json(false);
        }
        chats = JSON.parse(body).snapshot.chats;
        revision++;
        return Response.json(true);
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    await mkdir(folder);
    seedLegacyHistory(path, local);
    const cloud = await openCloud({
      directory,
      origin: gateway.url.origin,
      publishableKey: "fixture",
      workspace: () => ({ workspace: "project", privateValues }),
      tasks: async () => [],
    });
    await cloud({ action: "email", email: user.email });
    const state = await cloud({ action: "verify", code: "123456", workspace });
    expect(state.message).toContain("Synced");
    expect(writes).toHaveLength(2);
    for (const body of writes) {
      expect(body).not.toContain("31415926");
      expect(body).not.toContain("canary");
      expect(body).not.toContain("inert-placeholder");
    }
    const [remote] = chats;
    if (!remote) throw new Error("Expected upload");
    expect(remote.id).toBe(local.id);
    expect(remote.title).toBe("token=[redacted]");
    expect(remote.messages.map((m) => m.content)).toEqual([
      "Keep this\ntoken=[redacted]\n" +
        mixed.replaceAll("inert-placeholder", "[redacted]"),
      'Authorization: [redacted]\nPassword:\n "[redacted]"',
      actionText({
        ...interaction,
        action: {
          ...interaction.action,
          payload: { values: { keep, password: "[redacted]" } },
        },
      }),
      "Result: [redacted]",
      cookieSettings,
      [
        "~~~sh",
        "PASSWORD=[redacted]",
        "export DB_PASSWORD=[redacted]",
        "cat > .env <<'EOF'",
        "PASSWORD=[redacted]",
        "EOF",
        'echo "export PASSWORD=[redacted]" > .env && echo done',
        "PASSWORD=[redacted]; echo done",
        ...scriptWords.map(
          () => 'bash -c "export PASSWORD=[redacted] && echo done"',
        ),
        "sudo bash -c 'export PASSWORD=[redacted] && echo done'",
        "env bash -c 'export PASSWORD=[redacted] && echo done'",
        "bash -c 'echo hi # PASSWORD=[redacted]' && echo next",
        "sudo bash -c 'echo hi # ok' && PASSWORD=[redacted] echo next",
        "sudo bash -c 'echo hi # ok' <<EOF",
        "PASSWORD=[redacted]",
        "EOF",
        "bash -c 'echo PASSWORD=[redacted]'",
        'echo "<<EOF"',
        "bash -c 'cat <<EOF",
        "PASSWORD=[redacted]",
        "EOF'",
        "PASSWORD=[redacted] && echo last",
        'echo "export PASSWORD=[redacted]" && echo done',
        "~~~",
        "Keep this instruction.",
        ...scriptWords.map(
          () => 'bash -c "export PASSWORD=[redacted] && echo done"',
        ),
      ].join("\n"),
      codes.replaceAll("31415926", "[redacted]"),
      '{"mfa_code":0,"count":27,"otp":null}',
      "Review this diff.",
      card.replace("31415926", "[redacted]"),
    ]);
    expect(remote.messages[2]?.interaction?.action.payload).toEqual({
      values: { password: "[redacted]", keep },
    });
    expect((await cloud({ action: "sync" })).forks).toEqual([]);
    expect(writes).toHaveLength(2);

    privateValues = [];
    const more = turn("From another device");
    // JSONB may reorder form fields without changing the action text.
    const action = remote.messages[2]?.interaction?.action;
    if (action?.event !== "submit") throw new Error("Missing form submission");
    action.payload.values = { password: "[redacted]", keep };
    chats = [{ ...remote, messages: [...remote.messages, ...more] }];
    revision++;
    expect((await cloud({ action: "sync" })).forks).toEqual([]);
    expect(writes).toHaveLength(2);
    expect(storedChats(path)).toEqual([
      { ...local, messages: [...local.messages, ...more] },
    ]);
    const [reloaded] = await readHistory(path);
    if (!reloaded) throw new Error("Missing local history");
    const updated = {
      ...reloaded,
      messages: [...reloaded.messages, ...turn("Follow up")],
    };
    expect(
      await saveTurn(path, updated, local.messages.length + more.length),
    ).not.toBeNull();
    expect((await cloud({ action: "sync" })).forks).toEqual([]);
    expect(writes).toHaveLength(3);
    expect(writes[2]).not.toContain("canary");
    expect(writes[2]).not.toContain("inert-placeholder");
    expect(writes[2]).not.toContain("31415926");
    expect(chats[0]?.messages.at(-2)?.content).toBe("Follow up");
  } finally {
    gateway.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a second legacy device without a provider key honors the first device's masks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-peer-mask-"));
  try {
    const first = join(dir, "first.sqlite");
    const second = join(dir, "second.sqlite");
    const key = "opaque-canary";
    const prefix = "Try " + key + "\n";
    const choiceKey = "id-canary";
    const choice = {
      messageIndex: 3,
      action: {
        componentId: "pick",
        event: "choose" as const,
        payload: { id: choiceKey },
      },
    };
    const interaction = {
      messageIndex: 1,
      action: {
        componentId: "card-" + prefix.length,
        event: "submit" as const,
        payload: { values: { input1: key } },
      },
    };
    const legacy: AssistantSession = {
      id: randomUUID(),
      title: "Using " + key,
      messages: [
        { role: "user", content: "Use " + key + " and " + key + " here" },
        {
          role: "assistant",
          content:
            prefix +
            '<gen-ui name="ParameterForm">{"fields":[{"id":"input1","type":"text","label":"Input"}]}</gen-ui>',
        },
        { role: "user", content: actionText(interaction), interaction },
        { role: "assistant", content: "Result: " + key },
        { role: "user", content: actionText(choice), interaction: choice },
        { role: "assistant", content: "Done" },
      ],
    };
    seedLegacyHistory(first, legacy);
    seedLegacyHistory(second, legacy);
    const { chats } = await mergeHistory(first, [], undefined, [
      key,
      choiceKey,
    ]);
    expect(JSON.stringify(chats)).not.toContain("canary");
    expect(await mergeHistory(second, chats)).toEqual({ chats, forks: [] });
    expect(storedChats(second)).toEqual([legacy]);
    expect(await mergeHistory(second, [])).toEqual({ chats, forks: [] });
    const [shared] = chats;
    if (!shared) throw new Error("Expected shared chat");
    const left = { ...legacy, messages: [...legacy.messages, ...turn("Left")] };
    const right = {
      ...shared,
      messages: [...shared.messages, ...turn("Right")],
    };
    await saveTurn(second, left, legacy.messages.length);
    const forked = await mergeHistory(second, [right]);
    expect(forked.forks).toHaveLength(1);
    expect(JSON.stringify(forked)).not.toContain("canary");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("different configured keys on two devices combine masks without restoring either value", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-peer-keys-"));
  try {
    const a = join(dir, "a.sqlite");
    const b = join(dir, "b.sqlite");
    const first = "first-canary";
    const second = "second-canary";
    const overlap = "sk-" + "x".repeat(22) + ".suffix-canary";
    const chat = {
      id: randomUUID(),
      title: "Compare providers",
      messages: [
        ...turn("Compare " + first + " with " + second),
        ...turn("Use " + overlap),
      ],
    };
    seedLegacyHistory(a, chat);
    seedLegacyHistory(b, chat);
    const initial = await mergeHistory(a, [], undefined, [first, overlap]);
    const combined = await mergeHistory(b, initial.chats, undefined, [second]);
    expect(JSON.stringify(combined)).not.toContain("canary");
    expect(combined.forks).toEqual([]);
    expect(combined.chats[0]?.messages[0]?.content).toBe(
      "Compare [redacted] with [redacted]",
    );
    expect(await mergeHistory(a, combined.chats)).toEqual(combined);
    expect(await mergeHistory(b, [])).toEqual(combined);
    expect(storedChats(b)).toEqual([chat]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("distinct unmasked offline turns remain separate when their cloud text collides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-legacy-collision-"));
  try {
    const path = join(dir, "chats.sqlite");
    const base = { id: randomUUID(), title: "Test", messages: turn("Shared") };
    const local = {
      ...base,
      messages: [...base.messages, ...turn("password=left-canary")],
    };
    const remote = {
      ...base,
      messages: [
        ...base.messages,
        ...turn("password=right-canary"),
        ...turn("Right only"),
      ],
    };
    seedLegacyHistory(path, local);
    const { chats, forks } = await mergeHistory(path, [remote]);
    expect(forks).toHaveLength(1);
    expect(JSON.stringify(chats)).not.toContain("canary");
    const history = storedChats(path);
    expect(history.find((chat) => chat.id === forks[0]?.to)?.messages).toEqual(
      local.messages,
    );
    expect(
      history.find((chat) => chat.id === base.id)?.messages.at(-2)?.content,
    ).toBe("Right only");
    expect((await mergeHistory(path, chats)).forks).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real offline branches sync once without leaking a clipped title or a rotated key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-redacted-fork-"));
  try {
    const path = join(dir, "chats.sqlite");
    const prompt = "a".repeat(65) + " ghp_canary" + "x".repeat(25);
    const key = "sk-" + "x".repeat(22) + ".suffix-canary";
    const local = {
      id: randomUUID(),
      title: prompt.slice(0, 80),
      messages: [...turn(prompt), ...turn("Use " + key)],
    };
    seedLegacyHistory(path, local);
    const {
      chats: [shared],
    } = await mergeHistory(path, [], undefined, [key]);
    if (!shared) throw new Error("Missing chat");
    expect(shared.title).toBe("a".repeat(65) + " [redacted]");
    expect(JSON.stringify(shared)).not.toContain("canary");
    const left = { ...local, messages: [...local.messages, ...turn("Local")] };
    const right = {
      ...shared,
      messages: [
        ...shared.messages,
        ...turn("Remote\npassword: remote-canary"),
      ],
    };
    expect(await saveTurn(path, left, local.messages.length)).not.toBeNull();
    const { chats, forks } = await mergeHistory(path, [right]);
    expect(forks).toHaveLength(1);
    expect(chats).toHaveLength(2);
    expect(JSON.stringify(chats)).not.toContain("canary");
    const copy = chats.find((c) => c.id === forks[0]?.to);
    expect(copy?.title).toBe("Offline copy · " + shared.title);
    expect(copy?.messages.at(-2)?.content).toBe("Local");
    expect(chats.find((c) => c.id === local.id)?.messages.at(-2)?.content).toBe(
      "Remote\npassword: [redacted]",
    );
    expect((await mergeHistory(path, chats)).forks).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy header values, multiline keys and escaped JSON are scrubbed as complete fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-legacy-fields-"));
  try {
    const path = join(dir, "chats.sqlite");
    const chat = {
      id: randomUUID(),
      title: "Credentials",
      messages: [
        ...turn('Cookie: session="cookie-canary"; Path=/'),
        ...turn("Authorization: ApiKey header-canary"),
        ...turn(
          "password: -----BEGIN PRIVATE KEY-----\nkey-canary\n-----END PRIVATE KEY-----\nkeep",
        ),
        ...turn(String.raw`{\"token\":\"quoted-canary\"}`),
        ...turn('curl -H "Authorization: ApiKey header-canary"'),
        ...turn("DATABASE_URL=postgresql://user:db-canary@db.test/app"),
        ...turn('{"credentials":{"token":["nested-canary"]}}'),
        ...turn("MY_API_KEY: |\n  yaml-canary"),
        ...turn("passphrase: multiple words with secret-canary"),
        ...turn("DB_PASSWORD=punctuation,part-canary"),
        ...turn("DB_PASSWORD=word}more-canary"),
        ...turn(
          "-Cookie: old=1;\n+Cookie: new=2;\n  session=folded-canary\n unchanged",
        ),
        ...turn("PASSWORD=one word two-canary"),
        ...turn("PASSWORD=part'pass-canary"),
        ...turn("Password: <angle-canary>"),
        ...turn("Password:\n  example=wrapped-canary"),
        ...turn("PASSWORD=\nwrapped=fixture-canary"),
        ...turn("PASSWORD=\n\nwrapped=fixture-canary"),
        ...turn("Password:\r\n \r\n  p4ss=wrapped-canary"),
        ...turn("PASSWORD=\n\n  MODE=wrapped-canary"),
        ...turn("PASSWORD=\n\nabc=31415926"),
        ...turn("+Cookie: id=1;\n+  \n+  session=folded-canary"),
        ...turn("TOKEN=\n\npassword: inert-placeholder"),
        ...turn('api_key:\r\n \r\n  DB_PASSWORD="inert-placeholder"'),
        ...turn(
          "token:\n\n  client_secret=\n\n**Password:** inert-placeholder",
        ),
        ...turn("`Password: example} opaque-canary`"),
        ...turn(
          'curl -H "Authorization: Bearer header-canary" --request GET https://api.test',
        ),
        ...turn(
          "curl -H 'Proxy-Authorization: MyScheme header-canary' --verbose",
        ),
        ...turn(
          '<gen-ui name="DiffViewer" id="diff">{"diff":"+Authorization: Bearer card-canary","file":"headers.txt"}</gen-ui>',
        ),
      ],
    };
    seedLegacyHistory(path, chat);
    const { chats } = await mergeHistory(path, []);
    expect(JSON.stringify(chats)).not.toContain("canary");
    expect(JSON.stringify(chats)).not.toContain("inert-placeholder");
    expect(JSON.stringify(chats)).not.toContain("31415926");
    expect(chats[0]?.messages[4]?.content).toContain("keep");
    expect(chats[0]?.messages[8]?.content).toBe(
      'curl -H "Authorization: [redacted]"',
    );
    expect(chats[0]?.messages.at(-6)?.content).toBe(
      'curl -H "Authorization: [redacted]" --request GET https://api.test',
    );
    expect(chats[0]?.messages.at(-4)?.content).toBe(
      "curl -H 'Proxy-Authorization: [redacted]' --verbose",
    );
    expect(chats[0]?.messages.at(-2)?.content).toBe(
      '<gen-ui name="DiffViewer" id="diff">{"diff":"+Authorization: [redacted]","file":"headers.txt"}</gen-ui>',
    );
    expect(await mergeHistory(path, chats)).toEqual({ chats, forks: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a legacy form label protects both its default and its opaque response field", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-legacy-form-"));
  try {
    const path = join(dir, "chats.sqlite");
    const interaction = {
      messageIndex: 1,
      action: {
        componentId: "example",
        event: "submit" as const,
        payload: { values: { input1: "reply-canary" } },
      },
    };
    const form =
      '<gen-ui name="ParameterForm" id="example">{"fields":[{"id":"input1","type":"text","label":"Database password (required)","value":"default-canary"}]}</gen-ui>';
    seedLegacyHistory(path, {
      id: randomUUID(),
      title: "Form",
      messages: [
        { role: "user", content: "Configure" },
        { role: "assistant", content: "Setup\n" + form },
        { role: "user", content: actionText(interaction), interaction },
        { role: "assistant", content: "Done" },
      ],
    });
    const { chats } = await mergeHistory(path, []);
    expect(JSON.stringify(chats)).not.toContain("canary");
    expect(chats[0]?.messages[1]?.content).toBe("Setup\n[redacted]");
    expect(chats[0]?.messages[2]).toEqual({
      role: "user",
      content: "[redacted]",
    });
    expect(await mergeHistory(path, chats)).toEqual({ chats, forks: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redaction before a card preserves its implicit submission target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-card-offset-"));
  try {
    const path = join(dir, "chats.sqlite");
    const before = "token=offset-canary-with-long-value\n";
    const form =
      '<gen-ui name="ParameterForm">{"fields":[{"id":"city","type":"text","label":"City"}]}</gen-ui>';
    const interaction = {
      messageIndex: 1,
      action: {
        componentId: "card-" + before.length,
        event: "submit" as const,
        payload: { values: { city: "Brussels" } },
      },
    };
    seedLegacyHistory(path, {
      id: randomUUID(),
      title: "City",
      messages: [
        { role: "user", content: "Configure" },
        { role: "assistant", content: before + form },
        { role: "user", content: actionText(interaction), interaction },
        { role: "assistant", content: "Done" },
      ],
    });
    const { chats } = await mergeHistory(path, []);
    const messages = chats[0]?.messages;
    expect(JSON.stringify(chats)).not.toContain("canary");
    expect(messages?.[2]?.interaction).toEqual(interaction);
    expect(
      findComponent(
        messages?.[1]?.content ?? "",
        interaction.action.componentId,
      )?.name,
    ).toBe("ParameterForm");
    expect(await mergeHistory(path, chats)).toEqual({ chats, forks: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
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
