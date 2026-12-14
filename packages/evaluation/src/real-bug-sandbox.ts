import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const OUTPUT_BYTES = 24 * 1024;

export async function runBugSandbox(
  workspace: string,
  argv: string[],
  options: { signal: AbortSignal; oracle?: string },
) {
  options.signal.throwIfAborted();
  const proc = spawn(
    "/usr/bin/bwrap",
    [
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--setenv",
      "PATH",
      "/usr/bin",
      "--setenv",
      "HOME",
      "/tmp",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/lib",
      "/lib",
      // Hosts without a /lib64 directory (e.g. arm64) skip the bind.
      ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      workspace,
      "/workspace",
      ...(options.oracle ? ["--ro-bind", options.oracle, "/oracle.py"] : []),
      "--chdir",
      "/workspace",
      "--",
      "/usr/bin/prlimit",
      "--as=536870912",
      "--fsize=4194304",
      "--cpu=10",
      "--",
      ...argv,
    ],
    {
      env: {},
      signal: options.signal,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = Buffer.alloc(0);
  let stderr = Buffer.alloc(0);
  const tail = (prior: Buffer, chunk: Buffer) =>
    Buffer.concat([prior, chunk]).subarray(-OUTPUT_BYTES);
  proc.stdout.on("data", (chunk: Buffer) => {
    stdout = tail(stdout, chunk);
  });
  proc.stderr.on("data", (chunk: Buffer) => {
    stderr = tail(stderr, chunk);
  });
  const exit_code = await new Promise<number>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code) => resolve(code ?? 128));
  });
  return {
    exit_code,
    stdout: stdout.toString("utf8"),
    stderr: stderr.toString("utf8"),
  };
}

export async function verifyRealBug(
  workspace: string,
  oracle: string,
  id: string,
) {
  try {
    const result = await runBugSandbox(
      workspace,
      ["python3", "-I", "-B", "/oracle.py", id],
      { oracle, signal: AbortSignal.timeout(15_000) },
    );
    const { exit_code, stderr } = result;
    const status = !/^Ran 1 test in /m.test(stderr)
      ? "error"
      : exit_code === 0 && /^OK$/m.test(stderr)
        ? "passed"
        : exit_code === 1 && /^FAILED \(/m.test(stderr)
          ? "failed"
          : "error";
    return { status, ...result } as const;
  } catch (error) {
    return {
      status: "error",
      exit_code: null,
      stdout: "",
      stderr: String(error),
    } as const;
  }
}
