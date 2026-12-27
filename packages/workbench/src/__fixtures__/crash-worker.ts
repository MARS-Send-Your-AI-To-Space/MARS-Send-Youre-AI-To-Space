import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyPatch } from "@mars/codex-tools";
import type { RequestContext } from "@mars/contracts";
import { openRuntimeSession, type RuntimeMcp } from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import { createTaskStore } from "@mars/tasks";
import { createLocalWorkspaceProvider } from "@mars/workspaces";
import { createWorkbenchHost } from "../host";
import { HostCheckDefinitionSchema } from "../host-checks";

// Subprocess fixture for host-crash.test.ts. No cleanup can run at a crash point.
const [root, phase, queueLength] = process.argv.slice(2);
if (!root || !phase) throw new Error("Missing crash fixture arguments");
const repairCheck = HostCheckDefinitionSchema.parse({
  id: "verify-second-file",
  label: "Check second.txt",
  argv: ["verify-second-file"],
});
const repairDeadline = phase === "resume-repair-deadline";
const resume = [
  "resume",
  "resume-before-prompt",
  "race-reopen",
  "replay-small",
  "replay-mcp",
  "replay-fallback",
  "resume-repair",
  "resume-repair-deadline",
  "confirm",
  "restore",
  "queued",
  "queued-after",
  "queued-dispatched",
  "pause-published",
  "pause-unpublished",
  "drain",
].includes(phase);
const scope = { owner_id: "owner", project_id: "project" };
const context = (): RequestContext => ({
  schema_version: 1,
  scope,
  request_id: randomUUID(),
});
const store = await createTaskStore({ rootDir: join(root, "tasks") });
const workspace = await createLocalWorkspaceProvider({
  rootDir: join(root, "workspaces"),
  sourceRoot: join(root, "source"),
  artifacts: store.artifacts,
  approveCommand: ({ argv }) => argv.length === 1 && argv[0] === "fixture",
  sandbox: {
    isolation: "fixture",
    async verify() {},
    async cleanup() {},
    async run({ argv, workspaceDir }) {
      const check = argv[0] === repairCheck.id;
      const passed =
        !check || (await Bun.file(join(workspaceDir, "second.txt")).exists());
      if (!check)
        await appendFile(join(root, "commands"), `${argv.join(" ")}\n`);
      return {
        exitCode: passed ? 0 : 1,
        stdout: new TextEncoder().encode(
          passed ? "Command completed" : "Error: second.txt is missing",
        ),
        stderr: new Uint8Array(),
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        cancelled: false,
      };
    },
  },
});
const crash = () => process.kill(process.pid, "SIGKILL");
const done = Promise.withResolvers<void>();
let requests = 0;
const replayMcp: RuntimeMcp = async () => {
  const tools = Array.from({ length: Number(queueLength) }, (_, i) => ({
    name: "lookup_" + i,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  }));
  return {
    listServerIds: async () => ["fixture"],
    loader: {
      closeAll: async () => {},
      admitServers: async () => [
        {
          server_id: "fixture",
          status: "fulfilled",
          value: {
            descriptor: { tools },
            permissions: tools.map(({ name }) => ({
              capability: "tool.invoke",
              resource: name,
            })),
          },
        },
      ],
    } as unknown as Awaited<ReturnType<RuntimeMcp>>["loader"],
  };
};
const api = await createWorkbenchHost({
  ...(phase === "replay-mcp" ? { mcp: replayMcp } : {}),
  scope,
  workspaceLabel: "offline",
  canExecute: true,
  stateRoot: join(root, "host"),
  ...(phase === "final-repair" || phase === "resume-repair" || repairDeadline
    ? { checks: [repairCheck] }
    : {}),
  ...(phase === "patch" || phase === "restore"
    ? { conventions: { applyPatch } }
    : {}),
  store,
  ...(phase === "local" || phase === "reopen"
    ? {
        collectRecovered: (ctx, ref) =>
          workspace.collect(ctx, ref, { requireCurrentRevision: true }),
      }
    : {}),
  registry: await loadModelRegistry({ cwd: root, home: root, env: {} }),
  workspace: {
    ...workspace,
    async collect(...args) {
      if (["published", "local", "pause-published"].includes(phase)) crash();
      return workspace.collect(...args);
    },
    cwd: workspace.workspacePath,
    async reopen(ctx, id) {
      if (phase === "race-reopen")
        await store.steer(context(), id, "Saved during workspace reopen");
      const ref = await workspace.discover(ctx, id);
      if (!ref) throw new Error("Lost workspace");
      return ref;
    },
    async write(...args) {
      await workspace.write(...args);
      await appendFile(join(root, "writes"), `${args[2]}\n`);
      if (
        phase === "during" ||
        phase === "queued" ||
        phase === "queued-dispatched"
      )
        crash();
    },
  },
  async runtimeFactory(options) {
    assert.notEqual(
      phase,
      "reopen",
      "Automatic collection must not run the agent",
    );
    const deadline = Date.now() + 8_000;
    const runtime = await openRuntimeSession({
      ...options,
      ...(options.patch ? { editFormat: "apply_patch" as const } : {}),
      ...(repairDeadline
        ? {
            deadline,
            async mcp() {
              await writeFile(join(root, "setup"), "started");
              await Bun.sleep(Math.max(1, deadline - Date.now() + 50));
              throw new Error("Fixture setup interrupted");
            },
          }
        : {}),
      async fetch(_url, init) {
        requests++;
        if (phase === "queued-after" && requests === 2) crash();
        if ((phase === "after" || phase === "patch") && requests === 3) crash();
        if (resume && phase !== "queued" && requests === 1)
          await writeFile(join(root, "history"), String(init?.body));
        // The provider reissues completed calls with new IDs on recovery.
        const command =
          options.approvals.execute &&
          requests === 2 &&
          phase !== "final-repair" &&
          phase !== "resume-repair";
        const path =
          phase === "resume-repair"
            ? requests === 1
              ? "second.txt"
              : null
            : phase === "prepare" || phase === "drain"
              ? null
              : requests === 1
                ? "first.txt"
                : resume && requests === (options.approvals.execute ? 3 : 2)
                  ? "second.txt"
                  : null;
        const tool =
          phase === "patch" && requests === 2
            ? {
                name: "mars_apply_patch",
                args: {
                  patch:
                    "*** Begin Patch\n*** Update File: first.txt\n*** Move to: moved.txt\n@@\n-ok\n+changed\n*** End Patch",
                },
              }
            : command
              ? { name: "mars_execute", args: { argv: ["fixture"] } }
              : path
                ? { name: "mars_write", args: { path, content: "ok" } }
                : null;
        const delta = tool
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: phase + requests,
                  type: "function",
                  function: {
                    name: tool.name,
                    arguments: JSON.stringify(tool.args),
                  },
                },
              ],
            }
          : { content: "Finished." };
        return new Response(
          [
            "data: " +
              JSON.stringify({ choices: [{ delta, finish_reason: null }] }),
            "data: " +
              JSON.stringify({
                choices: [
                  {
                    delta: {},
                    finish_reason:
                      phase === "prepare"
                        ? "length"
                        : tool
                          ? "tool_calls"
                          : "stop",
                  },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 12 },
              }),
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    return {
      ...runtime,
      async run(instruction, repair) {
        if (phase === "replay-small") {
          assert.match(instruction, /Write two files/);
          assert.doesNotMatch(instruction, /deferred guidance/);
          crash();
        }
        if (phase === "before-prompt" || phase === "race-reopen") crash();
        const outcome = await runtime.run(instruction, repair);
        if (
          (phase === "final" || phase === "final-repair") &&
          outcome.status === "completed"
        )
          crash();
        if (phase === "pause-unpublished" && outcome.steering_deferred) crash();
        return outcome;
      },
      async dispose() {
        await runtime.dispose();
        done.resolve();
      },
    };
  },
});
if (phase === "reopen") {
  assert.equal((await api.inspect(context(), "task")).status, "completed");
} else if (resume) {
  if (
    phase === "replay-small" ||
    phase === "replay-fallback" ||
    phase === "replay-mcp"
  )
    await api.steer(context(), "task", "deferred guidance".padEnd(16000, '"'));
  if (phase === "resume-before-prompt")
    await api.steer(context(), "task", "Use the smallest change.");
  if (phase === "queued" || phase === "queued-after") {
    // Seven instructions fit this dispatch. Later batches survive a crash.
    for (let i = 0; i < Number(queueLength); i++)
      await api.steer(
        context(),
        "task",
        `instruction-${i}:`.padEnd(16 * 1024, "x"),
      );
  }
  if (phase === "confirm" || phase === "restore")
    await api.steer(
      context(),
      "task",
      phase === "restore"
        ? "Restore the original first.txt and write second.txt."
        : "Verified first write. Continue with second.",
    );
  const paused = await api.inspect(context(), "task");
  if (paused.status !== "paused") throw new Error("Expected crash recovery");
  if (
    phase === "resume" ||
    phase === "resume-before-prompt" ||
    phase.startsWith("pause-")
  ) {
    assert.equal(paused.recovery, "review_required");
    await assert.rejects(api.resume(context(), "task", paused.revision), {
      code: "conflict",
    });
    assert.equal(requests, 0);
  }
  await api.resume(
    context(),
    "task",
    paused.revision,
    paused.recovery === "review_required" ? true : undefined,
  );
} else {
  await api.create(context(), {
    schema_version: 1,
    scope,
    task_id: "task",
    session_id: "session",
    revision: 0,
    request: "Write two files",
    acceptance_criteria: ["Files exist"],
    budget: {
      max_tokens: 2000000,
      max_duration_ms: 120000,
      max_usd: 0,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  });
  await api.start(context(), {
    task_id: "task",
    expected_revision: 0,
    approvals: {
      read: true,
      write: true,
      execute: phase === "after" || phase === "final-repair",
    },
    ...(phase === "final-repair"
      ? {
          required_checks: [{ kind: "host_test", check_id: repairCheck.id }],
        }
      : {}),
  });
}
if (phase !== "reopen") await done.promise;
const task = await api.inspect(context(), "task");
if (phase === "resume-repair" || repairDeadline) {
  const view = await api.verification(context(), "task");
  await writeFile(
    join(root, "verdicts"),
    view.records.map(({ verdict }) => verdict).join(","),
  );
}
if (repairDeadline) {
  const artifacts = await Promise.all(
    task.artifacts.map(async (ref) =>
      new TextDecoder().decode(await store.artifacts.get(context(), ref)),
    ),
  );
  await writeFile(join(root, "artifacts"), JSON.stringify(artifacts));
}
const results = [];
for await (const event of store.events(context(), "task")) {
  if (event.producer !== "@mars/workbench") continue;
  const payload = JSON.parse(
    new TextDecoder().decode(
      await store.artifacts.get(context(), event.payload),
    ),
  );
  if (payload.operation === "runtime.result") results.push(payload.status);
}
await writeFile(join(root, "results"), results.join(","));
await writeFile(join(root, "status"), task.status);
await api.close();
await workspace.close();
await store.close();
