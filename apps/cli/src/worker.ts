import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BasePairingError,
  parseJoinKey,
} from "../../../packages/workbench/src/bases/pairing";
import {
  readSecureJsonIfExists,
  removeSecureFile,
} from "../../../packages/workbench/src/bases/state-store";
import {
  createStdinPrompter,
  WorkerRuntime,
} from "../../../packages/workbench/src/bases/worker-runtime";
import { parseArgs } from "./cli-args";
import { CliUsageError, unknownCommand } from "./cli-errors";
import { WORKER_USAGE } from "./usage";

function workerHome(): string {
  return process.env.MARS_WORKER_HOME ?? join(homedir(), ".mars", "worker");
}

function parseWorkerStartArgs(args: string[]): {
  joinLine: string;
  name: string | undefined;
  cwd: string | undefined;
} {
  const joinTokens: string[] = [];
  let name: string | undefined;
  let cwd: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--name" || arg.startsWith("--name=")) {
      if (name !== undefined)
        throw new CliUsageError("--name was given more than once.");
      if (arg === "--name") {
        const value = args[index + 1];
        if (value === undefined)
          throw new CliUsageError("--name requires a value.");
        name = value;
        index += 1;
      } else {
        name = arg.slice("--name=".length);
      }
      if (name.length === 0)
        throw new CliUsageError("--name requires a value.");
      continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      if (cwd !== undefined)
        throw new CliUsageError("--cwd was given more than once.");
      if (arg === "--cwd") {
        const value = args[index + 1];
        if (value === undefined)
          throw new CliUsageError("--cwd requires a value.");
        cwd = value;
        index += 1;
      } else {
        cwd = arg.slice("--cwd=".length);
      }
      if (cwd.length === 0) throw new CliUsageError("--cwd requires a value.");
      continue;
    }
    joinTokens.push(arg);
  }
  if (joinTokens.length === 0) {
    throw new CliUsageError(`Missing required <join-line>.\n${WORKER_USAGE}`);
  }
  let joinLine: string;
  if (joinTokens.length === 1) {
    const single = (joinTokens[0] ?? "").trim();
    joinLine = single.startsWith("mars worker start ")
      ? single
      : `mars worker start ${single}`;
  } else {
    const first = (joinTokens[0] ?? "").trim();
    joinLine = first.startsWith("mars worker start ")
      ? joinTokens.join(" ").trim()
      : `mars worker start ${joinTokens.join(" ").trim()}`;
  }
  try {
    parseJoinKey(joinLine);
  } catch (error) {
    if (error instanceof BasePairingError) {
      throw new CliUsageError(error.message);
    }
    throw new CliUsageError("The join line is not valid.");
  }
  return { joinLine, name, cwd };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      // A zombie child has exited; its parent has not reaped it yet.
      if (
        close >= 0 &&
        stat
          .slice(close + 1)
          .trimStart()
          .startsWith("Z")
      )
        return false;
    } catch {
      return false;
    }
  }
  return true;
}

function looksLikeWorkerProcess(pid: number): boolean {
  if (process.platform !== "linux") return true;
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return (
      cmdline.includes("worker") ||
      cmdline.includes("main.ts") ||
      cmdline.includes("mars")
    );
  } catch {
    return false;
  }
}

async function stopWorker(): Promise<void> {
  const runtimePath = join(workerHome(), "runtime.json");
  let raw: unknown = null;
  try {
    raw = readSecureJsonIfExists(runtimePath);
  } catch {
    throw new CliUsageError(
      "The worker runtime file could not be read safely.",
      1,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliUsageError("No running worker was found.", 1);
  }
  const data = raw as { pid?: unknown; token?: unknown };
  const pid = data.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    throw new CliUsageError("No running worker was found.", 1);
  }
  if (!processAlive(pid) || !looksLikeWorkerProcess(pid)) {
    try {
      removeSecureFile(runtimePath);
    } catch {
      // Stale runtime file cleanup is best effort.
    }
    throw new CliUsageError("No running worker was found.", 1);
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    throw new CliUsageError("No running worker was found.", 1);
  }
  const deadline = Date.now() + 8_000;
  let killed = false;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) {
      killed = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!killed && processAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The worker exited between checks.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    if (existsSync(runtimePath)) removeSecureFile(runtimePath);
  } catch {
    // The worker removes its own runtime file.
  }
  console.log("Stopped worker.");
}

export async function runWorker(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (action === "stop") {
    parseArgs({
      args: rest,
      strict: true,
      options: {},
      allowPositionals: false,
    });
    await stopWorker();
    return;
  }
  if (action !== "start") {
    throw new CliUsageError(
      action ? unknownCommand(action, "worker") : WORKER_USAGE,
    );
  }
  const parsed = parseWorkerStartArgs(rest);
  const prompter = createStdinPrompter();
  const runtime = new WorkerRuntime({
    joinLine: parsed.joinLine,
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
    prompter,
    onStatus: (line) => {
      console.log(line);
    },
  });
  let signalStop = false;
  const onSignal = () => {
    signalStop = true;
    // runtime.stop() cancels jobs, clears approvals, closes the channel and
    // writes the audit entry. Exit explicitly after it finishes so a handled
    // termination signal never leaves the process alive.
    void runtime.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const result = await runtime.start();
    if (result.reason === "revoked") {
      // The runtime already printed the revoke instructions.
    }
    process.exitCode = 0;
  } catch (error) {
    if (signalStop) {
      process.exitCode = 0;
      return;
    }
    if (error instanceof BasePairingError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    prompter.close?.();
  }
}
