/**
 * Entry point for the single-file worker build (scripts/build-worker.sh).
 * Runs the worker CLI without loading unrelated MARS commands:
 *   mars-worker-<target> start <join-line> [--name NAME] [--cwd DIR]
 *   mars-worker-<target> stop
 * The `worker` prefix is accepted too, so `mars-worker worker start ...` works.
 */
import { CliUsageError, cliErrorMessage } from "./cli-errors";
import { WORKER_USAGE } from "./usage";
import { runWorker } from "./worker";

const rawArgs = process.argv.slice(2);
const command = rawArgs[0] === "worker" ? "worker" : undefined;
const args = rawArgs[0] === "worker" ? rawArgs.slice(1) : rawArgs;

if (
  args.length === 0 ||
  args[0] === "--help" ||
  args[0] === "-h" ||
  args[0] === "help"
) {
  console.log(WORKER_USAGE);
  process.exit(0);
}

runWorker(args).catch((error: unknown) => {
  const message = cliErrorMessage(error);
  process.exitCode = error instanceof CliUsageError ? error.exitCode : 1;
  console.error(message);
  if (process.exitCode === 2 && !message.startsWith("Usage: mars")) {
    const group = command ? ` ${command}` : "";
    console.error(`Run 'mars${group} --help' for usage.`);
  }
});
