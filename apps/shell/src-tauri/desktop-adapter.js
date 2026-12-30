(() => {
  if (window !== window.top) return;
  let validate;
  Object.defineProperty(window, "__MARS_BIND__", {
    value(checkReply) {
      if (!validate) validate = checkReply;
    },
  });
  const ipc = window.__TAURI_INTERNALS__;
  const invoke = (command, payload, profile = false) =>
    ipc
      .invoke(
        command,
        profile
          ? { request: payload ?? {} }
          : payload === undefined
            ? {}
            : { payload },
      )
      .then((reply) => {
        const operation =
          typeof payload === "string"
            ? payload
            : (payload?.method ?? payload?.action);
        if (validate?.(command, operation, reply)) return reply;
        throw {
          kind: "desktop_host_transport",
          code: "invalid_response",
          message: "The desktop host returned an invalid response.",
        };
      })
      .catch((error) => {
        if (profile && validate?.("profile_error", undefined, error))
          throw error;
        if (error?.kind === "desktop_host_transport") throw error;
        throw {
          kind: "desktop_host_transport",
          code: "unavailable",
          message: "The desktop host is unavailable.",
        };
      });
  const expose = (name, api) =>
    Object.defineProperty(window, name, { value: Object.freeze(api) });
  if (location.pathname === "/account.html") {
    expose("marsLogin", {
      enrolling: window.__MARS_ENROLLING__ === true,
      singleAccount: true,
      submit: (action, name, password) =>
        invoke("login_submit", { action, name, password }),
    });
    return;
  }
  if (location.pathname === "/settings.html") {
    expose("marsModelSettings", {
      async close() {
        await invoke("model_settings_close");
      },
      hasKey: (id) => invoke("model_settings_has_key", id ?? null),
      setKey: (key, providerId) =>
        invoke("model_settings_set_key", { key, providerId }),
      openKeyPage: (id) => invoke("model_settings_open_key_page", id ?? null),
      listProviders: () => invoke("model_settings_list_providers"),
      setActiveChatProvider: (id) =>
        invoke("model_settings_set_active_chat_provider", id),
      addCustomProvider: (input) =>
        invoke("model_settings_add_custom_provider", input),
      removeCustomProvider: (id) =>
        invoke("model_settings_remove_custom_provider", id),
    });
    return;
  }
  if (location.pathname !== "/index.html") return;

  expose("marsElectronImport", {
    status: () => invoke("profile_electron_import_status", undefined, true),
    importProfile: (login) => invoke("profile_import_electron", login, true),
  });

  expose("marsAppearance", {
    setTheme: (theme) => invoke("set_desktop_theme", theme),
  });
  const workbench = [
    "workbench.describe",
    "tasks.list",
    "tasks.inspect",
    "tasks.events",
    "tasks.artifact",
    "tasks.diff",
    "tasks.changes",
    "tasks.verification",
    "tasks.evidence",
    "tasks.journal",
    "tasks.create",
    "tasks.combine",
    "tasks.start",
    "tasks.resume",
    "tasks.steer",
    "tasks.cancel",
    "tasks.export",
    "tasks.gitHandoff",
    "models.list",
    "skills.list",
    "memory.proposals.list",
    "skills.proposals.list",
    "memory.proposals.accept",
    "memory.proposals.reject",
    "skills.proposals.accept",
    "skills.proposals.reject",
    "folders.list",
    "folders.create",
    "folders.update",
    "folders.reorder",
    "folders.delete",
    "folders.assign_session",
    "chatUiMold.get",
    "chatUiMold.update",
    "chatUiMold.undo",
    "chatUiMold.reset",
  ];
  const team = [
    "team.state",
    "team.open",
    "team.send",
    "team.markRead",
    "team.setPinned",
    "team.setReaction",
    "team.resolveReference",
    "team.search",
    "team.searchCode",
    "team.switchViewer",
  ];
  const methods = (channel, names) =>
    Object.fromEntries(
      names.map((method) => [
        method,
        (params = {}) => invoke(channel, { method, params }),
      ]),
    );
  expose("marsWorkbench", methods("workbench_rpc", workbench));
  expose("marsTeamChat", methods("team_chat_call", team));
  expose("marsPatchHandoff", {
    save: (params) => invoke("patch_handoff_save", params),
  });
  expose("marsIde", { call: (request) => invoke("ide_call", request) });
  expose("marsCloud", {
    request: (request) => invoke("cloud_request", request),
  });
  expose("marsPilotDiagnostics", {
    async request(request) {
      return (await invoke("pilot_diagnostics_request", request)) ?? undefined;
    },
  });
  expose("marsAccount", {
    current: () => invoke("account_call", "current"),
    enroll: () => invoke("account_call", "enroll"),
    async signOut() {
      await invoke("account_call", "signOut");
    },
  });

  const disposers = new Set();
  const target = { kind: "WebviewWindow", label: "main" };
  const listen = (event, callback) => {
    let active = true;
    const handler = ipc.transformCallback((message) => {
      if (active && message?.event === event) callback(message.payload);
    });
    const registered = ipc.invoke("plugin:event|listen", {
      event,
      target,
      handler,
    });
    const unlisten = () => {
      if (!active) return;
      active = false;
      disposers.delete(unlisten);
      ipc.unregisterCallback(handler);
      void registered
        .then(
          (eventId) => {
            window.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener(
              event,
              eventId,
            );
            return ipc.invoke("plugin:event|unlisten", { event, eventId });
          },
          () => undefined,
        )
        .catch(() => undefined);
    };
    disposers.add(unlisten);
    void registered.catch(unlisten);
    return { registered, unlisten };
  };
  window.addEventListener(
    "pagehide",
    () => {
      for (const dispose of disposers) dispose();
    },
    { once: true },
  );

  const activeTurns = new Map();
  const deltas = new Set();
  let deltaListener;
  expose("marsAssistant", {
    async cancel(turnId) {
      const state = activeTurns.get(turnId);
      if (!state) return false;
      state.stopped = true;
      if (!state.started) return true;
      return (
        (await invoke("assistant_request", { action: "cancel", turnId })) ===
        true
      );
    },
    async request(payload) {
      const turn = payload?.turnId;
      if (typeof turn !== "string") return invoke("assistant_request", payload);
      if (activeTurns.has(turn))
        return { ok: false, error: "This turn is already in progress." };
      const state = { started: false, stopped: false };
      activeTurns.set(turn, state);
      try {
        if (deltaListener) await deltaListener.registered;
        if (state.stopped) return { ok: false, error: "Reply stopped." };
        state.started = true;
        return await invoke("assistant_request", payload);
      } finally {
        activeTurns.delete(turn);
      }
    },
    async setup() {
      return (await invoke("assistant_setup")) ?? undefined;
    },
    onDelta(callback) {
      if (!deltaListener)
        deltaListener = listen("mars-shell:assistant-delta", (delta) => {
          if (
            activeTurns.get(delta?.turnId)?.stopped === false &&
            Object.keys(delta).length === 2 &&
            typeof delta.text === "string" &&
            delta.text.length <= 32000
          ) {
            for (const deliver of deltas) deliver(delta);
          }
        });

      const deliver = (delta) => callback(delta);
      deltas.add(deliver);
      return () => {
        if (!deltas.delete(deliver) || deltas.size) return;
        deltaListener?.unlisten();
        deltaListener = undefined;
      };
    },
    onWorkbenchChanged(callback) {
      return listen("mars-shell:workbench-changed", () => callback()).unlisten;
    },
  });
  const edit = listen("mars-shell:ide-edit", (action) => {
    if (action !== "undo" && action !== "redo") return;
    const editor = document.activeElement;
    if (editor?.matches('[data-focus-key="ide-editor"]')) {
      editor.dispatchEvent(
        new CustomEvent("mars-ide-edit", { bubbles: true, detail: action }),
      );
    } else {
      document.execCommand(action);
    }
  });

  if (!/mac/i.test(window.navigator.platform))
    expose("marsMenu", {
      async act(action) {
        if (action === "paste" && /^win/i.test(window.navigator.platform)) {
          const doc = window.document;
          const target = doc.activeElement;
          const text = await window.navigator.clipboard.readText();
          if (!text) return;
          if (
            target !== doc.activeElement ||
            !doc.hasFocus() ||
            !doc.execCommand("insertText", false, text)
          )
            throw new Error("Paste unavailable");
          return;
        }
        if (action === "undo" || action === "redo") await edit.registered;
        await invoke("menu_act", action);
      },
    });
  const subscribe = (event, callback) => listen(event, callback).unlisten;
  expose("marsWelcome", {
    claim: () => invoke("welcome_claim"),
    async present() {
      await invoke("welcome_present");
    },
    async finish() {
      await invoke("welcome_finish");
    },
    onReplay: (callback) =>
      subscribe("mars:help-replay-intro", () => callback()),
    onSample: (callback) =>
      subscribe("mars:help-recorded-sample", () => callback()),
  });
  expose("marsExtensions", {
    list: () => invoke("extensions_call", { action: "list" }),
    install: (id) => invoke("extensions_call", { action: "install", id }),
    remove: (id) => invoke("extensions_call", { action: "remove", id }),
    onChanged: (callback) =>
      subscribe("mars-shell:extensions-changed", () => callback()),
  });
})();
