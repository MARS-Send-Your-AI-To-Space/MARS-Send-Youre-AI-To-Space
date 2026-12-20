import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadModelRegistry } from "@mars/providers";
import { type ParallelOptions, runParallelTasks } from "@mars/workbench";
import { CliUsageError } from "./cli-errors";

const USAGE = [
  'Usage: mars parallel --task "request" --model ID --model ID [--source DIR] [--jobs N] --approve-read [--approve-write]',
  "Run 2–8 free, tool-capable models against the same committed HEAD. Repeat an ID for multiple attempts.",
  "Approvals apply to all candidates. No command execution, verification or merge. Ctrl-C cancels the batch.",
  "Prints unverified answers and diffs as JSON. --jobs defaults to 2 (1–4).",
].join("\n");

export async function runParallel(
  args: string[],
  out: (line: string) => void = console.log,
  dependencies: Partial<
    Pick<ParallelOptions, "registry" | "runtimeFactory">
  > = {},
): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      source: { type: "string" },
      task: { type: "string" },
      model: { type: "string", multiple: true },
      jobs: { type: "string", default: "2" },
      "approve-read": { type: "boolean" },
      "approve-write": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    out(USAGE);
    return 0;
  }
  if (
    !values["approve-read"] ||
    !values.task?.trim() ||
    values.task.length > 16000 ||
    !values.model ||
    values.model.length < 2 ||
    values.model.length > 8 ||
    values.model.some((id) => !id.trim()) ||
    !/^[1-4]$/.test(values.jobs)
  )
    throw new CliUsageError(USAGE);

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const result = await runParallelTasks({
      sourceRoot: resolve(values.source ?? process.cwd()),
      request: values.task,
      candidates: values.model.map((modelId) => ({ modelId })),
      concurrency: Number(values.jobs),
      approvals: {
        read: true,
        write: values["approve-write"] === true,
        execute: false,
      },
      registry:
        dependencies.registry ??
        (await loadModelRegistry({ trustProjectConfig: false })),
      runtimeFactory: dependencies.runtimeFactory,
      signal: controller.signal,
    });
    out(JSON.stringify(result, null, 2));
    if (controller.signal.aborted) return 130;
    return result.retained ||
      result.candidates.some((c) => c.status !== "completed")
      ? 1
      : 0;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
