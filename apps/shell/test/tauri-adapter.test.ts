import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  loginReply,
  primaryReply,
  settingsReply,
} from "../src/renderer/tauri-replies";
import { BRIDGE_METHODS } from "../src/shared/methods";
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
  expect(login.window.marsModelSettings).toBeUndefined();
  expect(login.window.marsAssistant).toBeUndefined();
  expect(await login.window.marsLogin.submit("login", "user", "")).toBeNull();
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
