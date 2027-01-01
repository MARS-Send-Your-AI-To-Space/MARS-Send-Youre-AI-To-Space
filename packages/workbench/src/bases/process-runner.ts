/**
 * Real bounded command runner for Bases Execute (B1/B2).
 *
 * - Spawns an exact argv array with no shell.
 * - Inherits only a small base environment plus the request's env diff; never
 *   the worker's full environment.
 * - Enforces wall time, a combined stdout+stderr byte cap (with a clear
 *   truncation marker), bounded stdin and process-group kill (SIGTERM, then
 *   SIGKILL after a grace period).
 * - Supports cancellation through an AbortSignal and never leaves a child
 *   running after it resolves.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ExecRunner, ExecRunnerInput, ExecRunnerOutput } from "./execute";

export const DEFAULT_KILL_GRACE_MS = 2_000;
export const MAX_STDIN_BYTES = 64 * 1024;
export const OUTPUT_TRUNCATED_MARKER = "\n[output truncated]\n";

export interface ProcessRunnerOptions {
  /** Time between SIGTERM and SIGKILL when stopping a timed-out or cancelled job. */
  killGraceMs?: number;
  /** Base environment allowlisted for children; request env diff overlays it. */
  baseEnv?: Record<string, string>;
  /** Maximum stdin bytes accepted from a request (default 64 KiB). */
  maxStdinBytes?: number;
}

function defaultBaseEnv(): Record<string, string> {
  const allowed = [
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "SystemRoot",
    "ComSpec",
  ];
  const out: Record<string, string> = {};
  for (const name of allowed) {
    const value = process.env[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

function resolveArgv(input: ExecRunnerInput): string[] {
  if (input.argv && input.argv.length > 0) return [...input.argv];
  const text = input.command.trim();
  if (text.length === 0) return [];
  return text.split(/\s+/);
}

export function createProcessRunner(
  options: ProcessRunnerOptions = {},
): ExecRunner {
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const maxStdinBytes = options.maxStdinBytes ?? MAX_STDIN_BYTES;
  const baseEnv = options.baseEnv ?? defaultBaseEnv();

  return (input: ExecRunnerInput): Promise<ExecRunnerOutput> => {
    return new Promise<ExecRunnerOutput>((resolve, reject) => {
      const argv = resolveArgv(input);
      if (
        argv.length === 0 ||
        typeof argv[0] !== "string" ||
        argv[0].length === 0
      ) {
        reject(new Error("The command could not be started."));
        return;
      }
      const stdin = input.stdin ?? "";
      if (Buffer.byteLength(stdin, "utf8") > maxStdinBytes) {
        reject(new Error("The command input is above the 64 KiB limit."));
        return;
      }
      if (input.signal?.aborted) {
        resolve({
          exitCode: -1,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: true,
          durationMs: 0,
        });
        return;
      }
      const env: Record<string, string> = { ...baseEnv };
      for (const [name, value] of Object.entries(input.env)) {
        if (typeof value === "string") env[name] = value;
      }

      let child: ChildProcess;
      const startedAt = Date.now();
      try {
        child = spawn(argv[0]!, argv.slice(1), {
          cwd: input.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
          shell: false,
        });
      } catch {
        reject(new Error("The command could not be started."));
        return;
      }

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      const stdoutParts: string[] = [];
      const stderrParts: string[] = [];
      const markerBytes = Buffer.byteLength(OUTPUT_TRUNCATED_MARKER, "utf8");
      const captureLimit = Math.max(
        0,
        input.maxOutputBytes - Math.min(markerBytes, input.maxOutputBytes),
      );
      let capturedBytes = 0;
      let truncated = false;
      let markerAdded = false;
      let settled = false;
      let exited = false;
      let timedOut = false;
      let cancelled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutTimer = setTimeout(
        () => terminate("timeout"),
        Math.max(1, input.timeoutMs),
      );

      const appendMarker = (stream: "stdout" | "stderr") => {
        if (markerAdded) return;
        markerAdded = true;
        const marker = OUTPUT_TRUNCATED_MARKER.slice(0, input.maxOutputBytes);
        (stream === "stdout" ? stdoutParts : stderrParts).push(marker);
        input.onOutput?.(stream, marker);
      };

      const capture = (stream: "stdout" | "stderr", text: string): void => {
        if (text.length === 0) return;
        if (truncated) return;
        const bytes = Buffer.from(text, "utf8");
        if (capturedBytes >= captureLimit) {
          truncated = true;
          appendMarker(stream);
          return;
        }
        let take = bytes;
        if (capturedBytes + bytes.length > captureLimit) {
          let cut = captureLimit - capturedBytes;
          while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut--;
          take = bytes.subarray(0, cut);
          truncated = true;
        }
        if (take.length > 0) {
          capturedBytes += take.length;
          const piece = take.toString("utf8");
          (stream === "stdout" ? stdoutParts : stderrParts).push(piece);
          input.onOutput?.(stream, piece);
        }
        if (truncated) appendMarker(stream);
      };

      const killTree = (signal: NodeJS.Signals) => {
        const pid = child.pid;
        if (pid === undefined) return;
        if (process.platform !== "win32") {
          try {
            // Negative pid targets the detached process group (child + descendants).
            process.kill(-pid, signal);
            return;
          } catch {
            // Fall back to the direct child below.
          }
        }
        try {
          child.kill(signal);
        } catch {
          // The process already exited.
        }
      };

      const terminate = (reason: "timeout" | "cancelled") => {
        if (exited || cancelled || timedOut) return;
        if (reason === "timeout") timedOut = true;
        else cancelled = true;
        killTree("SIGTERM");
        if (killTimer === undefined) {
          killTimer = setTimeout(
            () => {
              if (!exited) killTree("SIGKILL");
            },
            Math.max(1, killGraceMs),
          );
        }
      };

      const onAbort = () => terminate("cancelled");
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        exited = true;
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        input.signal?.removeEventListener("abort", onAbort);
        const stdoutTail = stdoutDecoder.end();
        const stderrTail = stderrDecoder.end();
        capture("stdout", stdoutTail);
        capture("stderr", stderrTail);
        if (truncated && !markerAdded) appendMarker("stdout");
        resolve({
          exitCode: exitCode ?? -1,
          stdout: stdoutParts.join(""),
          stderr: stderrParts.join(""),
          timedOut,
          cancelled,
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        capture("stdout", stdoutDecoder.write(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        capture("stderr", stderrDecoder.write(chunk));
      });
      child.once("error", () => {
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        input.signal?.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        exited = true;
        reject(new Error("The command could not be started."));
      });
      child.once("close", (code) => finish(code));

      // Bounded stdin: write the provided input (if any) and close the pipe so
      // commands never wait for an interactive terminal.
      child.stdin?.on("error", () => {
        // EPIPE and similar: the command exited without reading stdin.
      });
      if (stdin.length > 0) {
        child.stdin?.write(stdin, "utf8");
      }
      child.stdin?.end();

      if (input.signal) {
        if (input.signal.aborted) terminate("cancelled");
      }
    });
  };
}
