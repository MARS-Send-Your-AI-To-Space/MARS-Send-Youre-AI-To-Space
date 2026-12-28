import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { createAssistant } from "../src/main/assistant";
import { createBridge } from "../src/main/bridge";
import { createDesktop } from "../src/main/desktop";
import { createLoopbackTransport } from "../src/main/transport";
import { DESKTOP_MODEL_CHANNEL } from "../src/shared/desktop-model";
import type { BridgeMethod, ParamsFor, ResultFor } from "../src/shared/methods";

const chatKey = "fixture-chat-key";
const taskKey = "fixture-task-key";

function stream(delta: object, finish_reason = "stop") {
  const frame = {
    choices: [{ index: 0, delta, finish_reason }],
    usage: { prompt_tokens: 50, completion_tokens: 10 },
  };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function loopbackModel(freeAgent: boolean, model: string) {
  const requests: {
    tools?: { function: { name: string } }[];
    messages: { role: string; tool_call_id?: string; content: string }[];
  }[] = [];
  const redirects: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/other") {
        redirects.push(request.method);
        return new Response(null, { status: 400 });
      }
      const body = (await request.json()) as (typeof requests)[number] & {
        model: string;
        stream: boolean;
      };
      const key = !freeAgent && body.tools?.length ? taskKey : chatKey;
      if (
        new URL(request.url).pathname !== "/v1/chat/completions" ||
        request.headers.get("authorization") !== `Bearer ${key}` ||
        body.model !== model ||
        body.stream !== true
      )
        return new Response(null, { status: 400 });
      requests.push(body);
      if (!body.tools?.length) return stream({ content: "Chat connected" });
      if (model === "redirect")
        return Response.redirect(new URL("/other", request.url), 307);
      if (!body.messages.some((message) => message.role === "tool"))
        return stream(
          {
            tool_calls: [
              {
                index: 0,
                id: "read-note",
                type: "function",
                function: {
                  name: "mars_read",
                  arguments: JSON.stringify({ path: "note.txt" }),
                },
              },
            ],
          },
          "tool_calls",
        );
      return stream({ content: "Read the note." });
    },
  });
  return { server, requests, redirects };
}

// Stub Electron, not the settings handlers or the Bun workbench process.
async function desktopFixture(directory: string, source: string) {
  const resources = join(directory, "resources");
  const state = join(directory, "local-workbench");
  await mkdir(resources);
  await symlink(process.execPath, join(resources, "bun"));
  await symlink(join(import.meta.dir, "../.."), join(resources, "apps"));
  await mkdir(state);
  await writeFile(join(state, "project.txt"), source);
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const sender = {};
  const electron = {
    app: { getPath: () => directory, getAppPath: () => resources },
    BrowserWindow: class {
      webContents = sender;
      isDestroyed() {
        return false;
      }
      loadURL() {}
    },
    ipcMain: { handle: handlers.set.bind(handlers) },
    safeStorage: { isEncryptionAvailable: () => false },
    Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
  } as unknown as Parameters<typeof createDesktop>[3]["electron"];
  const window = { webContents: {}, isDestroyed: () => false } as BrowserWindow;
  const desktop = await createDesktop(
    window,
    () => {},
    () => false,
    {
      electron,
      resources,
      locateDocker: async () => ({ path: undefined, host: undefined }),
    },
  );
  function settings(channel: string, ...args: unknown[]) {
    const handler = handlers.get(channel);
    if (!handler) throw Error("Missing settings handler");
    return handler(
      { sender, senderFrame: { url: "mars-shell://app/settings.html" } },
      ...args,
    );
  }
  async function connect() {
    const result = await desktop.resolve();
    if (!result.ok) throw Error(result.reason);
    const { connection } = result;
    const bridge = createBridge({
      connectionScope: connection.scope,
      transport: createLoopbackTransport(connection),
    });
    async function call<M extends BridgeMethod>(
      method: M,
      params: ParamsFor<M>,
    ) {
      const response = await bridge.call(method, params);
      if (!response.ok) throw Error(`${method}: ${response.error.message}`);
      return response.result as ResultFor<M>;
    }
    return { call, scope: connection.scope };
  }
  return { desktop, settings, connect, state };
}

for (const { freeAgent, id, model, modelId } of [
  {
    freeAgent: true,
    id: "gateway",
    model: "redirect",
    modelId: "gateway/redirect",
  },
  {
    freeAgent: false,
    id: "fixture",
    model: "reader",
    modelId: "fixture/reader",
  },
  {
    freeAgent: true,
    id: "ollama",
    model: "reader",
    modelId: "custom:ollama/reader",
  },
  {
    freeAgent: true,
    id: "google",
    model: "gemma-4-31b-it:free",
    modelId: "custom-model:google/gemma-4-31b-it:free",
  },
]) {
  test.skipIf(process.platform === "win32")(
    model === "redirect"
      ? "Agent never follows redirects from a custom provider"
      : freeAgent
        ? `Other provider enables Chat and a default Agent task with one key (${id})`
        : "Chat-only provider needs a separate host route for Agent tasks",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "mars-desktop-provider-"));
      const { server, requests, redirects } = loopbackModel(freeAgent, model);
      try {
        const source = join(directory, "project");
        await mkdir(source);
        const marker = randomUUID();
        await writeFile(join(source, "note.txt"), marker);
        const { desktop, settings, connect, state } = await desktopFixture(
          directory,
          source,
        );
        try {
          desktop.chatContext().settings();
          const provider = {
            id,
            kind: "openai-compatible",
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
          };
          expect(
            await settings(`${DESKTOP_MODEL_CHANNEL}:add-custom`, {
              ...provider,
              label: "Fixture",
              defaultModel: model,
              apiKey: chatKey,
              ...(freeAgent ? { freeAgentContextWindow: 32000 } : {}),
            }),
          ).toBe("session");
          expect(
            await readFile(join(state, "custom-providers.json"), "utf8"),
          ).not.toContain(chatKey);
          const assistant = createAssistant({
            directory: join(directory, "chat"),
            context: desktop.chatContext,
          });
          const loaded = await assistant.call({ action: "load" });
          if (!loaded.ok) throw Error(loaded.error);
          const reply = await assistant.call({
            action: "send",
            id: randomUUID(),
            text: "Hello",
            workspace: loaded.workspace,
            seenMessages: 0,
            consent: true,
            providerId: provider.id,
          });
          expect(reply.ok && reply.sessions[0]?.messages.at(-1)?.content).toBe(
            "Chat connected",
          );
          expect(requests).toHaveLength(1);
          expect(requests[0]?.tools ?? []).toHaveLength(0);

          const initial = await connect();
          const catalog = await initial.call("models.list", {});
          expect(
            catalog.models.find((m) => m.model_id === modelId),
          ).toMatchObject({
            tier: "local",
            eligible: freeAgent,
          });
          if (!freeAgent) {
            const home = join(
              state,
              "projects",
              initial.scope.project_id,
              "desktop-models",
            );
            await mkdir(home, { recursive: true });
            await writeFile(
              join(home, "models.json"),
              JSON.stringify({
                version: 1,
                // The host route relies on the provider from Model Settings.
                providers: [],
                models: [
                  {
                    id: modelId,
                    providerId: provider.id,
                    model: "reader",
                    capabilities: {
                      tools: true,
                      vision: false,
                      contextWindow: 32000,
                    },
                    pricing: { free: true },
                  },
                ],
                routes: { default: [modelId] },
              }),
            );
            // Rotate the session key to restart the host with the new route.
            expect(
              await settings(DESKTOP_MODEL_CHANNEL, taskKey, provider.id),
            ).toBe("session");
          }
          const { call, scope } = freeAgent ? initial : await connect();
          expect((await call("models.list", {})).default_model_id).toBe(
            modelId,
          );
          const task = await call("tasks.create", {
            task: {
              schema_version: 1,
              task_id: randomUUID(),
              session_id: randomUUID(),
              scope,
              request: "Read note.txt",
              acceptance_criteria: ["Leave the project unchanged"],
              budget: {
                max_tokens: 24000,
                max_usd: 0,
                max_duration_ms: 30000,
                max_depth: 0,
                max_concurrency: 1,
              },
              status: "pending",
              revision: 0,
              specialist_revision: null,
              artifacts: [],
            },
          });
          let result = await call("tasks.start", {
            task_id: task.task_id,
            expected_revision: task.revision,
            ...(!freeAgent ? { model_id: modelId } : {}),
            approvals: { read: true, write: false, execute: false },
          });
          const deadline = Date.now() + 15000;
          while (result.status === "running" && Date.now() < deadline) {
            await Bun.sleep(25);
            result = await call("tasks.inspect", { task_id: task.task_id });
          }
          if (model === "redirect") {
            expect(requests[1]?.tools?.length).toBeGreaterThan(0);
            expect(redirects).toEqual([]);
            expect(result.status).toBe("failed");
            return;
          }
          expect(result.status).toBe("completed");
          expect(requests).toHaveLength(3);
          expect(requests[1]?.tools?.map((t) => t.function.name)).toContain(
            "mars_read",
          );
          const tool = requests[2]?.messages.find(
            (message) => message.role === "tool",
          );
          expect(tool?.tool_call_id).toBe("read-note");
          expect(tool?.content).toContain(marker);
          expect(await readFile(join(source, "note.txt"), "utf8")).toBe(marker);
        } finally {
          await desktop.close();
        }
      } finally {
        await server.stop(true);
        await rm(directory, { recursive: true, force: true });
      }
    },
    60000,
  );
}
