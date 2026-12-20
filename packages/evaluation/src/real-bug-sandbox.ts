import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import type { RealBugSuite, RealBugTask } from "./real-bug-suite";

const OUTPUT_BYTES = 24 * 1024;
// Whole-trial aggregate limits, enforced by cgroup v2 across every descendant.
const MEMORY_MAX_BYTES = 512 * 1024 * 1024;
const PIDS_MAX = 128;
// Node 24 reserves >600 MiB of virtual address space even with --jitless.
// The cgroup still caps actual memory across the command tree at 512 MiB.
const JS_ADDRESS_SPACE_BYTES = 1024 * 1024 * 1024;

function failClosed(cause: unknown): never {
  throw new Error(
    "Aggregate trial limits unavailable: cannot create a cgroup v2 sandbox " +
      "cgroup with memory.max and pids.max. Run where the user owns a " +
      "delegated cgroup v2 subtree and point MARS_EVAL_CGROUP at it; refusing " +
      `to run unbounded. Cause: ${cause}`,
  );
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
function trialCgroup() {
  const base = process.env.MARS_EVAL_CGROUP ?? "/sys/fs/cgroup";
  if (!existsSync(join(base, "cgroup.procs")))
    failClosed(`${base} is not a cgroup v2 mount`);
  const dir = join(base, `mars-eval-${randomUUID()}`);
  for (;;) {
    try {
      createSandboxCgroup(base, dir);
      break;
    } catch (error) {
      // cgroupfs exposes virtual control files that cannot be unlinked.
      if (existsSync(dir)) rmdirSync(dir);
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
  return {
    dir,
    cleanup() {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          rmdirSync(dir);
          return;
        } catch (error) {
          if (attempt === 4) throw error;
          // Killed descendants can take a moment to reap.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
    },
  };
}

export type BugRuntime = { oracle: string; node: string | null };

// Root inside Bubblewrap's user namespace cannot traverse a private user home.
// Stage only the required files once, outside every candidate workspace.
export async function prepareBugRuntime(
  root: string,
  suite: RealBugSuite,
): Promise<BugRuntime> {
  const stage = async (source: string, name: string) => {
    if (process.getuid?.() !== 0) return source;
    const target = join(root, name);
    await copyFile(source, target);
    return target;
  };
  const needsNode = suite.manifest.tasks.some(
    ({ language }) => language === "javascript",
  );
  const node = needsNode ? Bun.which("node") : null;
  return {
    oracle: await stage(suite.oracle, "oracle.py"),
    node: node ? await stage(node, ".node") : null,
  };
}

export async function runBugSandbox(
  workspace: string,
  argv: string[],
  options: {
    signal: AbortSignal;
    oracle?: string;
    node: string | null;
    language: RealBugTask["language"];
  },
) {
  options.signal.throwIfAborted();
  // Toolchain managers may install Node outside /usr. Bind only its executable.
  const node =
    options.language === "javascript"
      ? (options.node ?? Bun.which("node"))
      : null;
  if (options.language === "javascript" && !node)
    throw new Error("JavaScript evaluations require Node.js on PATH");
  const cgroup = trialCgroup();
  try {
    const proc = spawn(
      "/bin/sh",
      [
        // Join before exec. All arguments, including candidate commands, pass
        // through as discrete argv entries and are never parsed as shell text.
        "-c",
        'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"',
        "mars-eval",
        cgroup.dir,
        "/usr/bin/bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "PATH",
        node ? "/runtime:/usr/bin" : "/usr/bin",
        "--setenv",
        "HOME",
        "/tmp",
        "--ro-bind",
        "/usr",
        "/usr",
        ...(node ? ["--ro-bind", node, "/runtime/node"] : []),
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
        `--as=${node ? JS_ADDRESS_SPACE_BYTES : MEMORY_MAX_BYTES}`,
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
  } finally {
    cgroup.cleanup();
  }
}

export async function verifyRealBug(
  workspace: string,
  runtime: BugRuntime,
  task: RealBugTask,
) {
  try {
    const result = await runBugSandbox(
      workspace,
      ["python3", "-I", "-B", "/oracle.py", task.task_id],
      {
        ...runtime,
        language: task.language,
        signal: AbortSignal.timeout(15_000),
      },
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
