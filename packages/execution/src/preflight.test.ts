import { expect, test } from "bun:test";
import { createExecutionRuntimeLoader } from "./preflight";

test("lazy execution load reports a contextual failure and retries", async () => {
  const cause = new Error("test import failure");
  const runtime = {};
  let attempts = 0;
  const load = createExecutionRuntimeLoader(async () => {
    if (++attempts === 1) throw cause;
    return runtime;
  });

  const first = load();
  expect(load()).toBe(first);
  await expect(first).rejects.toMatchObject({
    name: "ExecutionRuntimeLoadError",
    message: "Could not load the execution runtime. Retry the task.",
    cause,
  });

  const retry = load();
  expect(retry).not.toBe(first);
  await expect(retry).resolves.toBe(runtime);
  expect(load()).toBe(retry);
  expect(attempts).toBe(2);
});

test("a failed Bun module evaluation does not poison later task starts", () => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
      Bun.plugin({
        name: "fail-first-runtime",
        setup(build) {
          build.onLoad({ filter: /execution[\\\\/]src[\\\\/]runtime\\.ts$/ }, () => ({
            loader: "js",
            contents: 'if (!globalThis.ready) throw Error("not ready"); export const loaded = true;',
          }));
        },
      });
      const { loadExecutionRuntime } = await import("./preflight.ts");
      const failure = await loadExecutionRuntime().catch(error => error.name);
      if (failure !== "ExecutionRuntimeLoadError") throw Error("expected failure");
      globalThis.ready = true;
      if (!(await loadExecutionRuntime()).loaded) throw Error("retry failed");
    `,
    ],
    { cwd: import.meta.dir, stderr: "pipe" },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
});
