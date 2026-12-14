import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const OUTPUT_BYTES = 24 * 1024;
// Whole-trial aggregate limits, enforced by cgroup v2 across every descendant.
const MEMORY_MAX_BYTES = 512 * 1024 * 1024;
const PIDS_MAX = 128;

function failClosed(cause: unknown): never {
  throw new Error(
    "Aggregate trial limits unavailable: cannot create a cgroup v2 sandbox " +
      "cgroup with memory.max and pids.max. Run where the user owns a " +
      "delegated cgroup v2 subtree and point MARS_EVAL_CGROUP at it; refusing " +
      `to run unbounded. Cause: ${cause}`,
  );
}

// The shim joins the cgroup before exec, so no descendant can escape the
// aggregate limits; argv passes through as discrete arguments, never re-parsed.
async function sandboxHelper() {
  const dir = join(tmpdir(), `mars-eval-shim-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const helper = join(dir, "enter-cgroup.sh");
  await writeFile(
    helper,
    '#!/bin/sh\necho $$ > "$1/cgroup.procs" || exit 125\nshift\nexec "$@"\n',
  );
  return helper;
}

// cgroup v2 rejects enabling controllers below a populated non-root cgroup.
// Moving this runner into a leaf empties the base so it can enable them;
// only ever attempted once per process.
let movedSelf = false;

function createSandboxCgroup(base: string, dir: string) {
  // Best effort: the delegated base must enable controllers for children.
  try {
    writeFileSync(join(base, "cgroup.subtree_control"), "+memory +pids");
  } catch {
    // Already enabled or not writable; the limit writes below decide.
  }
  mkdirSync(dir);
  // A regular writable directory would accept the same writes yet enforce
  // nothing; real cgroups always contain cgroup.procs. Never run unbounded.
  if (!existsSync(join(dir, "cgroup.procs")))
    throw new Error(`${base} is not a cgroup v2 mount`);
  writeFileSync(join(dir, "memory.max"), String(MEMORY_MAX_BYTES));
  writeFileSync(join(dir, "pids.max"), String(PIDS_MAX));
}

// Places the whole command tree in a fresh cgroup v2 cgroup with aggregate
// memory/pids caps. Fails closed when the environment cannot enforce
// whole-trial limits.
async function trialCgroup() {
  const base = process.env.MARS_EVAL_CGROUP ?? "/sys/fs/cgroup";
  const dir = join(base, `mars-eval-${randomUUID()}`);
  for (;;) {
    try {
      createSandboxCgroup(base, dir);
      break;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      if (movedSelf) failClosed(error);
      try {
        const leaf = join(base, `mars-eval-runner-${process.pid}`);
        mkdirSync(leaf);
        writeFileSync(join(leaf, "cgroup.procs"), String(process.pid));
        movedSelf = true;
      } catch {
        failClosed(error);
      }
    }
  }
  const helper = await sandboxHelper();
  return {
    prefix: ["/bin/sh", helper, dir],
    cleanup() {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true });
          rmSync(dirname(helper), { recursive: true, force: true });
          return;
        } catch {
          // Killed descendants can take a moment to reap.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
    },
  };
}

export async function runBugSandbox(
  workspace: string,
  argv: string[],
  options: { signal: AbortSignal; oracle?: string },
) {
  options.signal.throwIfAborted();
  const cgroup = await trialCgroup();
  const proc = spawn(
    cgroup.prefix[0],
    [
      ...cgroup.prefix.slice(1),
      "/usr/bin/bwrap",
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
  try {
    const exit_code = await new Promise<number>((resolve, reject) => {
      proc.once("error", reject);
      proc.once("close", (code) => resolve(code ?? 128));
    });
    return {
      exit_code,
      stdout: stdout.toString("utf8"),
      stderr: stderr.toString("utf8"),
    };
  } finally {
    cgroup.cleanup();
  }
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
