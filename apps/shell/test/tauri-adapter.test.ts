import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { BRIDGE_METHODS } from "../src/shared/methods";
import {
  loginReply,
  primaryReply,
  settingsReply,
} from "../src/shared/tauri-replies";
import { TEAM_CHAT_METHODS } from "../src/shared/team-chat";

const source = readFileSync(
  new URL("../src-tauri/desktop-adapter.js", import.meta.url),
  "utf8",
);
function webview(pathname = "/index.html", platform = "Linux") {
  const calls: unknown[] = [];
  let next = 0;
  let reply: unknown = null;
  let hide = () => {};
  const handlers = new Map<number, (event: unknown) => void>();
  const events = new Map<string, number>();
  const context = {
    navigator: { platform },
    addEventListener(name: string, handler: () => void) {
      if (name === "pagehide") hide = handler;
    },
    __TAURI_INTERNALS__: {
      transformCallback(handler: (event: unknown) => void) {
        handlers.set(++next, handler);
        return next;
      },
      unregisterCallback(id: number) {
        handlers.delete(id);
      },
      async invoke(command: string, args: { event: string; handler: number }) {
        if (command === "plugin:event|listen") {
          events.set(args.event, args.handler);
          return args.handler;
        }
        if (command === "plugin:event|unlisten") return;
        calls.push([command, args]);
        if (reply instanceof Error) throw reply.message;
        return reply;
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener(event: string) {
        events.delete(event);
      },
    },
  };
  const window = Object.assign(context, { top: context }) as unknown as Window;
  runInNewContext(source, { window, location: { pathname } });
  window.__MARS_BIND__?.(
    pathname === "/account.html"
      ? loginReply
      : pathname === "/settings.html"
        ? settingsReply
        : primaryReply,
  );
  return {
    window,
    calls,
    handlers,
    events,
    hide,
    respond: (value: unknown) => {
      reply = value;
    },
  };
}

test("Windows paste inserts text only while the original field has focus", async () => {
  const { window, calls } = webview("/index.html", "Win32");
  const edits: unknown[] = [];
  const document = {
    activeElement: {},
    hasFocus: () => true,
    execCommand: (...args: unknown[]) => edits.push(args),
  };
  Object.assign(window, { document });
  Object.assign(window.navigator, {
    clipboard: { readText: async () => "<plain>" },
  });
  await window.marsMenu?.act("paste");
  const pending = window.marsMenu?.act("paste");
  document.activeElement = {};
  await expect(pending).rejects.toThrow("Paste unavailable");
  expect(edits).toEqual([["insertText", false, "<plain>"]]);
  expect(calls).toEqual([]);
});

test("Electron import is primary-only and validates both native replies and failures", async () => {
  for (const path of ["/account.html", "/settings.html"]) {
    expect(webview(path).window.marsElectronImport).toBeUndefined();
  }
  const { window, calls, respond } = webview();
  const api = window.marsElectronImport;
  if (!api) throw new Error("Expected the primary import bridge");
  const uiPreferences = {
    appearance: "mars" as const,
    mods: ["compact" as const],
  };
  respond({ state: "ready", uiPreferences });
  expect((await api.status()).state).toBe("ready");
  respond({
    chatsImported: 1,
    masksImported: 0,
    forksImported: 0,
    layoutImported: true,
    modelSettingsImported: false,
    uiPreferences,
  });
  expect((await api.importProfile()).uiPreferences).toEqual(uiPreferences);
  expect(calls).toEqual([
    ["profile_electron_import_status", { request: {} }],
    ["profile_import_electron", { request: {} }],
  ]);
  respond({
    state: "ready",
    uiPreferences: { ...uiPreferences, token: "unexpected" },
  });
  await expect(api.status()).rejects.toMatchObject({
    code: "invalid_response",
  });
  respond(new Error("electronRunning"));
  await expect(api.importProfile()).rejects.toBe("electronRunning");
  respond(new Error("unknown error"));
  await expect(api.importProfile()).rejects.toMatchObject({
    code: "unavailable",
  });
});

test("Tauri exposes only the window's contract, preserves cloud null and scopes the menu", async () => {
  const { window, calls } = webview();
  expect(Object.keys(window.marsWorkbench ?? {}).sort()).toEqual(
    [...BRIDGE_METHODS].sort(),
  );
  expect(Object.keys(window.marsTeamChat ?? {}).sort()).toEqual(
    [...TEAM_CHAT_METHODS].sort(),
  );
  expect(window.marsModelSettings).toBeUndefined();
  expect(window.marsLogin).toBeUndefined();
  expect(webview("/index.html", "MacIntel").window.marsMenu).toBeUndefined();
  expect(await window.marsMenu?.act("open-project")).toBeUndefined();
  expect(calls[0]).toEqual(["menu_act", { payload: "open-project" }]);
  expect(await window.marsCloud?.request({ action: "status" })).toBeNull();
  expect(await window.marsAssistant?.setup()).toBeUndefined();
  expect(await window.marsPilotDiagnostics?.request("preview")).toBeUndefined();
  const settings = webview("/settings.html");
  expect(settings.window.marsWorkbench).toBeUndefined();
  expect(settings.window.marsLogin).toBeUndefined();
  await settings.window.marsModelSettings?.close?.();
  expect(settings.calls.pop()).toEqual(["model_settings_close", {}]);
  settings.respond("cleared");
  expect(
    await settings.window.marsModelSettings?.setKey(null, "openrouter"),
  ).toBe("cleared");
  expect(settings.calls[0]).toEqual([
    "model_settings_set_key",
    { payload: { key: null, providerId: "openrouter" } },
  ]);
  const login = webview("/account.html");
  expect(login.window.marsLogin.singleAccount).toBe(true);
  expect(login.window.marsModelSettings).toBeUndefined();
  expect(login.window.marsAssistant).toBeUndefined();
  expect(await login.window.marsLogin.submit("login", "user", "")).toBeNull();
});

test("Tauri native Workbench allowlist matches the desktop bridge contract", () => {
  const commands = readFileSync(
    new URL("../src-tauri/src/commands.rs", import.meta.url),
    "utf8",
  );
  const allowlist = commands.match(
    /const WORKBENCH_METHODS: &\[&str\] = &\[([\s\S]*?)\];/,
  )?.[1];
  const methods = Array.from(
    allowlist?.matchAll(/"([^"]+)"/g) ?? [],
    (match) => match[1],
  );
  expect(methods.sort()).toEqual([...BRIDGE_METHODS].sort());
});

test("Tauri routes proposal requests through the Workbench and validates replies", async () => {
  const { window, calls, respond } = webview();
  const params = { status: "pending" } as const;
  respond({ ok: true, result: [] });
  expect(
    await window.marsWorkbench?.["memory.proposals.list"]?.(params),
  ).toEqual({ ok: true, result: [] });
  expect(calls).toEqual([
    ["workbench_rpc", { payload: { method: "memory.proposals.list", params } }],
  ]);
  respond({ ok: true, result: {} });
  await expect(
    window.marsWorkbench?.["memory.proposals.list"]?.(params),
  ).rejects.toMatchObject({ code: "invalid_response" });
});

test("reply validation follows the command and method, not just ok", async () => {
  const { window, respond } = webview();
  respond({ ok: true, result: [] });
  expect(await window.marsWorkbench?.["tasks.list"]({})).toEqual({
    ok: true,
    result: [],
  });
  const invalid = { kind: "desktop_host_transport", code: "invalid_response" };
  await expect(
    window.marsWorkbench?.["workbench.describe"]({}),
  ).rejects.toMatchObject(invalid);
  respond({ ok: true, value: { pinned: true } });
  await expect(window.marsTeamChat?.["team.state"]({})).rejects.toMatchObject(
    invalid,
  );
  respond({ ok: true, kind: "done" });
  await expect(
    window.marsIde?.call({ action: "workspace" }),
  ).rejects.toMatchObject(invalid);
  respond({
    ok: true,
    workspace: "a".repeat(64),
    sessions: [{}],
    configured: true,
    canConfigure: true,
  });
  await expect(
    window.marsAssistant?.request({ action: "load" }),
  ).rejects.toMatchObject(invalid);
  const settings = webview("/settings.html");
  const fallback = {
    providers: [],
    activeChatProvider: "test",
    preferredChatProvider: "saved",
    secureStorageAvailable: true,
  };
  settings.respond(fallback);
  expect(await settings.window.marsModelSettings?.listProviders()).toEqual(
    fallback,
  );
  settings.respond({
    providers: [{}],
    activeChatProvider: "test",
    secureStorageAvailable: true,
  });
  await expect(
    settings.window.marsModelSettings?.listProviders(),
  ).rejects.toMatchObject(invalid);
});

test("unsubscribing before registration resolves and pagehide both release JS callbacks", async () => {
  const { window, handlers, events, hide } = webview();
  const event = "mars-shell:workbench-changed";
  let changes = 0;
  const stop = window.marsAssistant?.onWorkbenchChanged(() => changes++);
  const callback = handlers.get(events.get(event) ?? -1);
  callback?.({ event, payload: null });
  stop?.();
  stop?.();
  callback?.({ event, payload: null });
  expect(changes).toBe(1);
  await Promise.resolve();
  expect(events.has(event)).toBe(false);
  expect(handlers.size).toBe(1);
  window.marsAssistant?.onDelta(() => {});
  window.marsWelcome?.onSample(() => {});
  hide();
  await Promise.resolve();
  expect(handlers.size).toBe(0);
  expect(events.size).toBe(0);
});

test("Stop targets only the active turn and validates the cancel acknowledgement", async () => {
  const { window, calls, respond } = webview();
  const assistant = window.marsAssistant;
  if (!assistant?.cancel) throw new Error("Missing Tauri cancellation");
  const turnId = crypto.randomUUID();
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  respond(promise);
  const result = assistant.request({
    action: "send",
    turnId,
    id: crypto.randomUUID(),
    workspace: "a".repeat(64),
    text: "keep my draft",
    seenMessages: 0,
    consent: true,
  });
  expect(await assistant.cancel?.("wrong")).toBe(false);
  expect(calls).toHaveLength(1);
  respond({ ok: false, error: "invalid" });
  await expect(assistant.cancel?.(turnId)).rejects.toMatchObject({
    code: "invalid_response",
  });
  respond(false);
  expect(await assistant.cancel?.(turnId)).toBe(false);
  respond(true);
  expect(await assistant.cancel?.(turnId)).toBe(true);
  expect(calls.at(-1)).toEqual([
    "assistant_request",
    { payload: { action: "cancel", turnId } },
  ]);
  const stopped = { ok: false, error: "Reply stopped." } as const;
  resolve(stopped);
  expect(await result).toEqual(stopped);
  expect(await assistant.cancel?.(turnId)).toBe(false);
});

test("the import service verifies the selected Electron account without modifying its registry", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { basename, join } = await import("node:path");
  const { openAccounts } = await import("../src/main/accounts");
  const root = await mkdtemp(join(tmpdir(), "mars-import-"));
  try {
    const store = await openAccounts(root);
    const password = "an example passphrase";
    await store.submit({ action: "create", name: "Ada", password });
    const second = await store.submit({
      action: "create",
      name: "Grace",
      password,
    });
    if (typeof second === "string") throw new Error(second);
    const registry = join(root, "desktop-accounts.json");
    const before = await readFile(registry);
    const verify = async (name: string, secret: string) => {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "../src-tauri/service-bridge.ts"),
          "electron-import-login",
        ],
        {
          stdin: new Blob([JSON.stringify({ root, name, password: secret })]),
          stdout: "pipe",
        },
      );
      return new Response(child.stdout).json();
    };
    expect(await verify("Ada", "incorrect password")).toBeNull();
    expect(await verify("Ada", password)).toEqual({ account: "" });
    expect(await verify("Grace", password)).toEqual({
      account: basename(second.directory),
    });
    expect(await readFile(registry)).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test("only the primary window can publish the resolved desktop palette", async () => {
  const { window, calls, respond } = webview();
  expect(webview("/settings.html").window.marsAppearance).toBeUndefined();
  expect(webview("/account.html").window.marsAppearance).toBeUndefined();
  await window.marsAppearance?.setTheme("mars");
  expect(calls).toEqual([["set_desktop_theme", { payload: "mars" }]]);
  respond("mars");
  await expect(window.marsAppearance?.setTheme("dark")).rejects.toMatchObject({
    code: "invalid_response",
  });
});
