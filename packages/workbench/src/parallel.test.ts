import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RuntimeSessionOptions, resolveEditFormat } from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import { runParallel } from "../../../apps/cli/src/parallel";
import { type ParallelOptions, runParallelTasks } from "./parallel";
import { openWorktreeBatch } from "./parallel-worktrees";

const cleanups: string[] = [];
afterEach(async () => {
  for (const path of cleanups.splice(0))
    await rm(path, { recursive: true, force: true });
});

async function fixture() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "mars-parallel-test-")),
  );
  cleanups.push(root);
  const sourceRoot = join(root, "source repo");
  await mkdir(sourceRoot);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      { cwd: sourceRoot },
    );
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  };
  git("init", "--template=", "-b", "main");
  await writeFile(join(sourceRoot, "file"), "base\n");
  await writeFile(join(sourceRoot, ".gitignore"), "ignored\n");
  await writeFile(join(sourceRoot, ".env"), "EXCLUDED=yes\n");
  git("add", ".");
  git("commit", "--no-gpg-sign", "-m", "base");
  const base = git("rev-parse", "HEAD");
  const registry = (
    await loadModelRegistry({ home: root, cwd: sourceRoot, env: {} })
  ).extend({
    providers: [
      {
        id: "fixture",
        kind: "openai-compatible",
        baseUrl: "https://fixture.invalid/v1",
        apiKeyEnv: "FIXTURE",
      },
    ],
    env: { FIXTURE: "simulated" },
    models: ["a", "b", "bad", "paid"].map((model) => ({
      id: `fixture/${model}`,
      providerId: "fixture",
      model,
      capabilities: { tools: true, vision: false, contextWindow: 32768 },
      pricing:
        model === "paid"
          ? { free: false, inputPerMTokUsd: 1, outputPerMTokUsd: 1 }
          : { free: true },
    })),
  });
  const options = {
    sourceRoot,
    registry,
    approvals: { read: true, write: true, execute: false },
    request: "Edit file",
    candidates: [{ modelId: "fixture/a" }, { modelId: "fixture/b" }],
    concurrency: 2,
  };
  return { root, git, base, options };
}

function simulate(
  run: (
    session: RuntimeSessionOptions,
    cancelled: Promise<void>,
  ) => Promise<void>,
  onCancel?: () => void,
): NonNullable<ParallelOptions["runtimeFactory"]> {
  return async (session) => {
    const model = session.registry.getModel(session.modelId ?? "");
    if (!model) throw new Error("Unexpected model");
    const cancelled = Promise.withResolvers<void>();
    return {
      sessionId: "fixture",
      modelId: model.id,
      toolNames: [],
      editFormat: resolveEditFormat(model, { patchAvailable: false }),
      journalSnapshot: () => ({ session_id: "fixture", entries: [] }),
      journalPath: join(session.stateDir, "fixture.jsonl"),
      async run() {
        await run(session, cancelled.promise);
        return {
          status: "completed",
          content: `Answer from ${model.id}`,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            reserved_usd: 0,
            reserved_tokens: 0,
            deadline: Date.now() + 1000,
          },
        };
      },
      async cancel() {
        cancelled.resolve();
        onCancel?.();
      },
      async dispose() {},
      async steer() {},
    };
  };
}

test("CLI compares distinct edits at a fixed HEAD without touching dirty source or other linked checkouts", async () => {
  const { root, git, base, options } = await fixture();
  const source = options.sourceRoot;
  const sibling = join(root, "other");
  git("worktree", "add", "--detach", sibling, base);
  await writeFile(join(source, "file"), "my staged edit");
  git("add", "file");
  await writeFile(join(source, "file"), "my unstaged edit");
  await writeFile(join(sibling, "file"), "other edit");
  const index = await readFile(join(source, ".git/index"));
  const worktrees = git("worktree", "list", "--porcelain");
  const seen: RuntimeSessionOptions[] = [];
  const both = Promise.withResolvers<void>();
  const output: string[] = [];
  const exit = await runParallel(
    [
      "--task",
      options.request,
      "--source",
      source,
      "--model",
      "fixture/a",
      "--model",
      "fixture/b",
      "--approve-read",
      "--approve-write",
    ],
    (line) => output.push(line),
    {
      registry: options.registry,
      runtimeFactory: simulate(async (session) => {
        seen.push(session);
        if (seen.length === 2) both.resolve();
        await both.promise;
        const bytes = await session.tools.read("file");
        if (Buffer.from(bytes).toString() !== "base\n")
          throw new Error("Unexpected baseline");
        await session.tools.write("file", Buffer.from(`${session.modelId}\n`));
      }),
    },
  );
  const result = JSON.parse(output.join(""));
  expect(result).toMatchObject({
    base,
    verified: false,
    retained: null,
    changed_paths: [{ path: "file", candidates: [0, 1] }],
    candidates: ["fixture/a", "fixture/b"].map((model) => ({
      model,
      status: "completed",
      answer: `Answer from ${model}`,
      diff: {
        files: [
          {
            path: "file",
            status: "modified",
            patch: expect.stringContaining(`+${model}\n`),
          },
        ],
      },
    })),
  });
  expect(exit).toBe(0);
  expect(new Set(seen.map((s) => s.cwd)).size).toBe(2);
  expect(new Set(seen.map((s) => s.task.task_id)).size).toBe(2);
  for (const session of seen) {
    expect(session.task.request).toBe(options.request);
    expect(session.approvals).toEqual(options.approvals);
    expect(existsSync(session.cwd)).toBe(false);
  }
  expect(git("worktree", "list", "--porcelain")).toBe(worktrees);
  expect(await readFile(join(source, ".git/index"))).toEqual(index);
  expect(await readFile(join(source, "file"), "utf8")).toBe("my unstaged edit");
  expect(await readFile(join(sibling, "file"), "utf8")).toBe("other edit");
});

test("a failed attempt does not block queued models; all start at the pinned commit", async () => {
  const { git, options, base } = await fixture();
  const launched: string[] = [];
  const result = await runParallelTasks({
    ...options,
    concurrency: 1,
    candidates: [{ modelId: "fixture/bad" }, ...options.candidates],
    runtimeFactory: simulate(async ({ modelId, tools }) => {
      launched.push(modelId ?? "");
      if (modelId === "fixture/bad") {
        await writeFile(join(options.sourceRoot, "file"), "later");
        git("commit", "--no-gpg-sign", "-am", "advance fixture HEAD");
        throw new Error("private failure detail");
      }
      if (Buffer.from(await tools.read("file")).toString() !== "base\n")
        throw new Error("Incorrect commit");
    }),
  });
  expect(launched).toEqual(["fixture/bad", "fixture/a", "fixture/b"]);
  expect(result.base).toBe(base);
  expect(git("rev-parse", "HEAD")).not.toBe(base);
  expect(result.candidates.map((c) => c.status)).toEqual([
    "failed",
    "completed",
    "completed",
  ]);
  expect(JSON.stringify(result)).not.toContain("private failure detail");
  expect(result.retained).toBeNull();
});

test("batch abort cancels the active runtime, skips queued attempts and drains cleanup", async () => {
  const { options } = await fixture();
  const controller = new AbortController();
  let launches = 0;
  let cancels = 0;
  const result = await runParallelTasks({
    ...options,
    signal: controller.signal,
    concurrency: 1,
    runtimeFactory: simulate(
      async (_, cancelled) => {
        launches++;
        controller.abort();
        await cancelled;
      },
      () => cancels++,
    ),
  });
  expect(launches).toBe(1);
  expect(cancels).toBeGreaterThanOrEqual(1);
  expect(result.candidates.map((c) => c.status)).toEqual([
    "cancelled",
    "cancelled",
  ]);
  expect(result.retained).toBeNull();
});

test("read-only approval excludes Git, secret files, write and execute; a cancelled candidate does not cancel peers", async () => {
  const { options } = await fixture();
  const denials: string[] = [];
  const result = await runParallelTasks({
    ...options,
    approvals: { ...options.approvals, write: false },
    candidates: [
      { modelId: "fixture/a", signal: AbortSignal.abort() },
      { modelId: "fixture/a" },
    ],
    runtimeFactory: simulate(async ({ tools, cwd }) => {
      for (const file of [".git", ".env"])
        if (existsSync(join(cwd, file)))
          throw new Error("Unfiltered workspace");
      await tools
        .write("file", Buffer.from("blocked"))
        .catch(() => denials.push("write"));
      await tools.execute(["false"]).catch(() => denials.push("execute"));
    }),
  });
  expect(denials).toEqual(["write", "execute"]);
  expect(result.candidates.map((c) => c.status)).toEqual([
    "cancelled",
    "completed",
  ]);
  expect(result.changed_paths).toEqual([]);
  expect(result.retained).toBeNull();
});

test("invalid limits, missing read approval, execution or a paid candidate fail before any launch", async () => {
  const { options } = await fixture();
  let launches = 0;
  const runtimeFactory = simulate(async () => {
    launches++;
  });
  for (const change of [
    { concurrency: 0 },
    { concurrency: 5 },
    { candidates: [] },
    { approvals: { ...options.approvals, read: false } },
    { approvals: { ...options.approvals, execute: true } },
    { candidates: [...options.candidates, { modelId: "fixture/paid" }] },
  ]) {
    await expect(
      runParallelTasks({ ...options, ...change, runtimeFactory }),
    ).rejects.toThrow();
  }
  expect(launches).toBe(0);
});

test("CLI requires read approval even with write approval", async () => {
  await expect(
    runParallel([
      "--task",
      "edit",
      "--model",
      "a",
      "--model",
      "b",
      "--approve-write",
    ]),
  ).rejects.toThrow("Usage: mars parallel");
});

test("CLI returns 130 if Git preflight fails during an interrupt", async () => {
  const { root, options } = await fixture();
  const listeners = process.listeners("SIGINT");
  const run = runParallel(
    [
      "--source",
      root,
      "--task",
      options.request,
      "--model",
      "fixture/a",
      "--model",
      "fixture/b",
      "--approve-read",
    ],
    () => {},
    { registry: options.registry, runtimeFactory: simulate(async () => {}) },
  );
  const interrupt = process
    .listeners("SIGINT")
    .find((listener) => !listeners.includes(listener));
  interrupt?.("SIGINT");
  expect(await run).toBe(130);
  expect(process.listeners("SIGINT")).toEqual(listeners);
});

test("an abort during session creation disposes without dispatching the task", async () => {
  const { options } = await fixture();
  const controller = new AbortController();
  let launches = 0;
  let disposed = 0;
  const result = await runParallelTasks({
    ...options,
    concurrency: 1,
    signal: controller.signal,
    async runtimeFactory(session) {
      const runtime = await simulate(async () => {
        launches++;
      })(session);
      controller.abort();
      return {
        ...runtime,
        async dispose() {
          disposed++;
        },
      };
    },
  });
  expect(launches).toBe(0);
  expect(disposed).toBe(1);
  expect(result.candidates.map((c) => c.status)).toEqual([
    "cancelled",
    "cancelled",
  ]);
  expect(result.retained).toBeNull();
});

test("source filters and checkout hooks are not inherited", async () => {
  const { options, git, root } = await fixture();
  await writeFile(
    join(options.sourceRoot, ".gitattributes"),
    "file filter=fixture\n",
  );
  git("add", ".gitattributes");
  git("commit", "--no-gpg-sign", "-m", "attributes");
  git("config", "filter.fixture.required", "true");
  await writeFile(join(root, "post-checkout"), "#!/bin/sh\nexit 1\n", {
    mode: 0o700,
  });
  git("config", "core.hooksPath", root);
  const batch = await openWorktreeBatch(options.sourceRoot);
  const tree = await batch.checkout();
  expect(await readFile(join(tree.path, "file"), "utf8")).toBe("base\n");
  await tree.remove();
  expect(await batch.close()).toBeNull();
});

test("a commit containing a symlink fails before checkout", async () => {
  const { options, git } = await fixture();
  git(
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${git("rev-parse", "HEAD:file")},link`,
  );
  git("commit", "--no-gpg-sign", "-m", "symlink");
  await expect(openWorktreeBatch(options.sourceRoot)).rejects.toThrow(
    "regular files",
  );
});

test("a different worktree moved into an owned path is never removed", async () => {
  const { options, git, root } = await fixture();
  const batch = await openWorktreeBatch(options.sourceRoot);
  const tree = await batch.checkout();
  const aside = join(batch.root, "aside");
  const other = join(root, "other");
  git("worktree", "add", "--detach", other, batch.base);
  await rename(tree.path, aside);
  await rename(other, tree.path);
  await expect(tree.remove()).rejects.toThrow();
  expect(await readFile(join(tree.path, "file"), "utf8")).toBe("base\n");
  await rename(tree.path, other);
  await rename(aside, tree.path);
  await tree.remove();
  expect(await batch.close()).toBeNull();
  expect(git("-C", other, "rev-parse", "HEAD")).toBe(batch.base);
});

test("cleanup refuses tracked, hidden-index and ignored edits and preserves usable private Git metadata", async () => {
  const { options, git } = await fixture();
  const batch = await openWorktreeBatch(options.sourceRoot);
  const tree = await batch.checkout();
  const file = join(tree.path, "file");
  await writeFile(file, "dirty");
  await expect(tree.remove()).rejects.toThrow();
  git("-C", tree.path, "update-index", "--assume-unchanged", "file");
  await expect(tree.remove()).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("dirty");
  git("-C", tree.path, "update-index", "--no-assume-unchanged", "file");
  await writeFile(file, "base\n");
  await writeFile(join(tree.path, "ignored"), "keep");
  await expect(tree.remove()).rejects.toThrow();
  expect(await batch.close()).toBe(batch.root);
  expect(git("-C", tree.path, "rev-parse", "HEAD")).toBe(batch.base);
  expect(await readFile(join(tree.path, "ignored"), "utf8")).toBe("keep");
  await unlink(join(tree.path, "ignored"));
  await tree.remove();
  expect(await batch.close()).toBeNull();
  expect(existsSync(batch.root)).toBe(false);
});
