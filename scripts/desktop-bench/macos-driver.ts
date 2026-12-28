import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import {
  aggregateMemory,
  parseFootprint,
  parseTop,
  parseVmmap,
} from "./memory";
import { attributeProcesses, isWebKit, parseProcesses } from "./process-tree";
import type {
  App,
  AppIdentity,
  LiveRun,
  Options,
  Phase,
  ProcessRecord,
} from "./types";

interface Bundle extends AppIdentity {
  executable: string;
}

interface CommandOptions {
  env?: Record<string, string | undefined>;
  timeout?: number;
  interactive?: boolean;
}

export interface Runtime {
  command(args: string[], options?: CommandOptions): Promise<string>;
  spawn(executable: string): number;
  waitForWindow(
    pid: number,
    width: number,
    height: number,
    timeout: number,
  ): Promise<void>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  uid: number;
}

async function command(
  args: string[],
  options?: CommandOptions,
): Promise<string> {
  const child = Bun.spawn(args, {
    stdin: options?.interactive ? "inherit" : "ignore",
    stderr: options?.interactive ? "inherit" : "pipe",
    stdout: options?.interactive ? "inherit" : "pipe",
    env: options?.env ?? { ...process.env, LC_ALL: "C" },
    timeout: options?.timeout ?? 30_000,
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout ? new Response(child.stdout).text() : "",
    child.stderr ? new Response(child.stderr).text() : "",
  ]);
  if (exit !== 0)
    throw new Error(
      `${args.slice(0, args[0] === "/bin/sh" ? 1 : 2).join(" ")} exited with ${exit}${stderr ? `: ${stderr.trim()}` : ""}`,
    );
  return stdout;
}

async function readBundle(
  path: string,
  run: Runtime["command"],
): Promise<Bundle> {
  const bundlePath = await realpath(path);
  if (!bundlePath.endsWith(".app"))
    throw new Error(`Expected a packaged .app bundle: ${path}`);
  const info = join(bundlePath, "Contents", "Info.plist");
  const setting = async (key: string) =>
    (
      await run(["/usr/bin/plutil", "-extract", key, "raw", "-o", "-", info])
    ).trim();
  const [bundleId, executableName] = await Promise.all([
    setting("CFBundleIdentifier"),
    setting("CFBundleExecutable"),
  ]);
  if (
    !bundleId ||
    !executableName ||
    basename(executableName) !== executableName
  ) {
    throw new Error(`Invalid bundle metadata: ${info}`);
  }
  const executable = join(bundlePath, "Contents", "MacOS", executableName);
  await access(executable, 1);
  return { bundlePath, bundleId, executable };
}

async function processSnapshot(runtime: Runtime): Promise<ProcessRecord[]> {
  const ps = ["/bin/ps", "-xww", "-U", String(runtime.uid), "-o"];
  const [tree, args] = await Promise.all([
    runtime.command([...ps, "pid=,ppid=,rss=,comm="]),
    runtime.command([...ps, "pid=,args="]),
  ]);
  return parseProcesses(tree, args);
}

async function sample(
  included: ReturnType<typeof attributeProcesses>,
  runtime: Runtime,
) {
  const top = await runtime
    .command(["/usr/bin/top", "-l", "1", "-stats", "pid,mem"])
    .then(parseTop)
    .catch(() => new Map<number, number>());
  const footprints = new Map<
    number,
    {
      physicalBytes: number;
      source: "top" | "footprint" | "vmmap";
    }
  >();
  for (const record of included.included) {
    const topBytes = top.get(record.pid);
    if (topBytes !== undefined) {
      footprints.set(record.pid, { physicalBytes: topBytes, source: "top" });
      continue;
    }
    const pid = String(record.pid);
    const footprint = await runtime
      .command(["/usr/bin/footprint", "-p", pid])
      .then(parseFootprint)
      .catch(() => undefined);
    if (footprint !== undefined) {
      footprints.set(record.pid, {
        physicalBytes: footprint,
        source: "footprint",
      });
      continue;
    }
    const vmmap = await runtime
      .command(["/usr/bin/vmmap", "-summary", pid])
      .then(parseVmmap)
      .catch(() => undefined);
    if (vmmap !== undefined)
      footprints.set(record.pid, { physicalBytes: vmmap, source: "vmmap" });
  }
  return aggregateMemory(included.included, included.excluded, footprints);
}

export function schedule(
  options: Pick<Options, "coldRuns" | "warmRuns" | "interleave">,
): { app: App; phase: Phase }[] {
  const apps = ["electron", "tauri"] as const;
  const results: { app: App; phase: Phase }[] = [];
  if (!options.interleave) {
    for (const app of apps) {
      for (let index = 0; index < options.coldRuns; index++)
        results.push({ app, phase: "cold" });
      for (let index = 0; index < options.warmRuns; index++)
        results.push({ app, phase: "warm" });
    }
    return results;
  }
  for (
    let index = 0;
    index < Math.max(options.coldRuns, options.warmRuns);
    index++
  ) {
    for (const app of index % 2 === 0 ? apps : [...apps].reverse()) {
      if (index < options.coldRuns) results.push({ app, phase: "cold" });
      if (index < options.warmRuns) results.push({ app, phase: "warm" });
    }
  }
  return results;
}

function stripArguments(snapshot: LiveRun["idle"]): LiveRun["idle"] {
  return {
    ...snapshot,
    processes: snapshot.processes.map((record) => ({ ...record, args: "" })),
    excluded: snapshot.excluded.map((record) => ({ ...record, args: "" })),
  };
}

export async function measureRun(
  runtime: Runtime,
  options: Options,
  bundles: Record<App, Bundle>,
  app: App,
  phase: Phase,
  prime = false,
): Promise<LiveRun | undefined> {
  const bundle = bundles[app];
  const other = bundles[app === "electron" ? "tauri" : "electron"];
  if (phase === "cold")
    await runtime.command(["/usr/bin/sudo", "-n", "/usr/sbin/purge"]);
  const baseline = await processSnapshot(runtime);
  const existing = baseline.find((record) =>
    [bundle, other].some(
      ({ executable }) =>
        record.command === executable ||
        record.args === executable ||
        record.args.startsWith(`${executable} `),
    ),
  );
  if (existing)
    throw new Error(
      `Quit both packaged apps before benchmarking (found PID ${existing.pid})`,
    );
  const before = new Set(baseline.map((record) => record.pid));
  const lingering = [bundle, other].flatMap(
    (identity) =>
      attributeProcesses(baseline, [], before, identity, options.exclude, {
        allowDelta: false,
      }).included,
  );
  if (lingering.length)
    throw new Error(
      `Quit both packaged apps and their WebKit processes before benchmarking (found PID ${lingering[0]?.pid})`,
    );
  const started = runtime.now();
  const pid = runtime.spawn(bundle.executable);
  const observed = new Map<
    number,
    ReturnType<typeof attributeProcesses>["included"][number]
  >();
  function currentTree(processes: ProcessRecord[]) {
    const tree = attributeProcesses(
      processes,
      [pid],
      before,
      bundle,
      options.exclude,
      { otherBundles: [other] },
    );
    for (const record of tree.included)
      observed.set(record.pid, observed.get(record.pid) ?? record);
    return tree;
  }

  function treeForSample(processes: ProcessRecord[]) {
    const tree = currentTree(processes);
    if (!tree.included.some((record) => record.pid === pid))
      throw new Error(`Desktop app exited before memory sampling (PID ${pid})`);
    return tree;
  }

  async function measure(): Promise<LiveRun | undefined> {
    await runtime.waitForWindow(
      pid,
      options.windowWidth,
      options.windowHeight,
      options.startupTimeoutMs,
    );
    const startupMs = runtime.now() - started;
    await runtime.sleep(options.settleMs);
    if (prime) return undefined;
    const idle = stripArguments(
      await sample(treeForSample(await processSnapshot(runtime)), runtime),
    );

    if (options.chatHook) {
      await runtime.command(["/bin/sh", "-c", options.chatHook], {
        interactive: true,
        timeout: 180_000,
        env: {
          ...process.env,
          BENCH_APP: app,
          BENCH_APP_PATH: bundle.bundlePath,
          BENCH_APP_PID: String(pid),
          BENCH_PHASE: phase,
        },
      });
    } else {
      console.error(
        `[${app}/${phase}] Run the same chat workload now; sampling in ${options.chatSettleMs} ms.`,
      );
    }
    await runtime.sleep(options.chatSettleMs);
    const chat = stripArguments(
      await sample(treeForSample(await processSnapshot(runtime)), runtime),
    );
    return { app, phase, startupMs, idle, chat };
  }

  async function cleanUp() {
    const processes = await processSnapshot(runtime);
    const pending = currentTree(processes);
    const excluded = new Set(pending.excluded.map((record) => record.pid));
    const survivors = processes.filter((record) => {
      const previous = observed.get(record.pid);
      return previous?.command === record.command && !excluded.has(record.pid);
    });
    // A delta alone is not proof of ownership; let the XPC host reap those helpers.
    const killable = new Set([pid]);
    for (const record of observed.values()) {
      if (
        record.attribution === "bundle" ||
        (record.attribution === "descendant" && killable.has(record.ppid))
      ) {
        killable.add(record.pid);
      }
    }
    for (const record of survivors)
      if (killable.has(record.pid)) runtime.signal(record.pid, "SIGTERM");
    for (let attempt = 0; attempt < 25; attempt++) {
      await runtime.sleep(200);
      const active = (await processSnapshot(runtime)).filter(
        (record) =>
          survivors.some(
            (previous) =>
              previous.pid === record.pid &&
              previous.command === record.command,
          ) ||
          (!before.has(record.pid) &&
            isWebKit(record) &&
            currentTree([record]).included.some(
              (helper) => helper.attribution === "bundle",
            )),
      );
      if (!active.length) break;
      if (attempt === 12) {
        for (const record of active)
          if (killable.has(record.pid)) runtime.signal(record.pid, "SIGKILL");
      }
      if (attempt === 24)
        throw new Error(
          `Attributed processes did not exit: ${active.map((record) => record.pid).join(", ")}. Re-run on a dedicated desktop with other WebKit apps closed.`,
        );
    }
  }

  return measure().then(
    async (run) => {
      await cleanUp();
      return run;
    },
    async (error: unknown) => {
      await cleanUp().catch((cleanupError: unknown) => {
        console.error("Desktop benchmark cleanup failed:", cleanupError);
      });
      throw error;
    },
  );
}

async function createRuntime(
  directory: string,
): Promise<{ runtime: Runtime; close(): void }> {
  const probe = join(directory, "window-probe");
  await command(
    [
      "/usr/bin/swiftc",
      join(import.meta.dir, "window-probe.swift"),
      "-o",
      probe,
    ],
    { timeout: 120_000 },
  );
  const child = Bun.spawn([probe], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  async function line() {
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline !== -1) {
        const value = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        return value;
      }
      const result = await reader.read();
      if (result.done)
        throw new Error("macOS window probe stopped unexpectedly");
      buffered += result.value;
    }
  }
  try {
    if ((await line()) !== "READY")
      throw new Error("Could not start the macOS window probe");
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    runtime: {
      command,
      spawn: (path) =>
        Bun.spawn([path], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }).pid,
      waitForWindow: async (pid, width, height, timeout) => {
        child.stdin.write(`${pid} ${width} ${height} ${timeout}\n`);
        child.stdin.flush();
        const result = await line();
        if (result !== "VISIBLE")
          throw new Error(result.replace(/^ERROR /u, ""));
      },
      signal: (pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      },
      sleep: (ms) => Bun.sleep(ms),
      now: () => performance.now(),
      uid: userInfo().uid,
    },
    close: () => {
      child.stdin.end();
      child.kill();
    },
  };
}

export async function measureOnMac(options: Options) {
  if (process.platform !== "darwin")
    throw new Error("Live runs require macOS; use --dry-run on this platform");
  if (!options.electronApp || !options.tauriApp)
    throw new Error("Both --electron-app and --tauri-app are required");
  const [electron, tauri, macOS, architecture] = await Promise.all([
    readBundle(options.electronApp, command),
    readBundle(options.tauriApp, command),
    command(["/usr/bin/sw_vers", "-productVersion"]),
    command(["/usr/bin/uname", "-m"]),
  ]);
  if (electron.bundlePath === tauri.bundlePath)
    throw new Error("Provide two distinct packaged apps");
  const directory = await mkdtemp(join(tmpdir(), "mars-desktop-bench-"));
  try {
    const { runtime, close } = await createRuntime(directory);
    try {
      const runs: LiveRun[] = [];
      let lastApp: App | undefined;
      for (const { app, phase } of schedule(options)) {
        if (phase === "warm" && lastApp !== app) {
          console.error(`[${app}/warm] Priming the app and file cache`);
          await measureRun(
            runtime,
            options,
            { electron, tauri },
            app,
            "warm",
            true,
          );
        }
        console.error(`[${app}/${phase}] Measuring startup, idle and chat`);
        const run = await measureRun(
          runtime,
          options,
          { electron, tauri },
          app,
          phase,
        );
        if (run) runs.push(run);
        lastApp = app;
      }
      return {
        runs,
        host: { macOS: macOS.trim(), architecture: architecture.trim() },
        bundles: { electron, tauri },
      };
    } finally {
      close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
