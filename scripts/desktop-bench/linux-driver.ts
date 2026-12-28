import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { machine, release, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { schedule } from "./macos-driver";
import { aggregateMemory, parseProcStatus, parseSmapsRollup } from "./memory";
import { attributeProcesses } from "./process-tree";
import type {
  App,
  AppIdentity,
  LiveRun,
  MemorySample,
  Options,
  Phase,
  ProcessRecord,
} from "./types";

interface LinuxApp extends AppIdentity {
  executable: string;
}

interface LinuxProcess extends ProcessRecord {
  session: number;
}

interface WindowRuntime {
  command(args: string[], timeout?: number): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface LinuxRuntime extends Omit<WindowRuntime, "command"> {
  snapshot(): Promise<LinuxProcess[]>;
  spawn(app: LinuxApp): Promise<number>;
  waitForWindow(
    pid: number,
    width: number,
    height: number,
    timeout: number,
  ): Promise<void>;
  readMemory(pid: number, filename: "smaps_rollup" | "status"): Promise<string>;
  dropCaches(): Promise<boolean>;
  runChat(hook: string, env: Record<string, string>): Promise<void>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

export async function parseLinuxProcesses(
  output: string,
  readCommand: (pid: number) => Promise<readonly [string, string]>,
): Promise<LinuxProcess[]> {
  return Promise.all(
    output.split("\n").flatMap((line) => {
      const match = line.match(
        /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S)\s+(.+)$/u,
      );
      if (!match?.[6] || match[5] === "Z") return [];
      const pid = Number(match[1]);
      const [ppid, session, rssKiB] = [
        Number(match[2]),
        Number(match[3]),
        Number(match[4]),
      ];
      const comm = match[6].trim();
      return [
        readCommand(pid).then(([exe, cmdline]) => ({
          pid,
          ppid,
          session,
          rssKiB,
          command: exe || cmdline.split("\0", 1)[0] || comm,
          args: cmdline.replaceAll("\0", " ").trimEnd(),
        })),
      ];
    }),
  );
}

export async function waitForX11Window(
  runtime: WindowRuntime,
  pid: number,
  width: number,
  height: number,
  timeout: number,
): Promise<void> {
  const deadline = runtime.now() + timeout;
  const query = (args: string[]) =>
    runtime.command(
      args,
      Math.max(1, Math.min(1000, Math.ceil(deadline - runtime.now()))),
    );
  let lastSize = "none";
  let resizeAfter = 0;
  while (runtime.now() < deadline) {
    const windows = (await query(["wmctrl", "-lp"]))
      .split("\n")
      .flatMap((line) => {
        const match = line.match(/^(0x[\da-f]+)\s+-?\d+\s+(\d+)\s/iu);
        return match?.[1] ? [{ id: match[1], owner: Number(match[2]) }] : [];
      });
    const owners = new Set([pid]);
    if (windows.length && !windows.some(({ owner }) => owner === pid)) {
      const session = await query([
        "ps",
        "-s",
        String(pid),
        "-o",
        "pid=",
      ]).catch(() => "");
      for (const owner of session.trim().split(/\s+/u))
        owners.add(Number(owner));
      owners.delete(0);
    }
    for (const { id, owner } of windows) {
      if (!owners.has(owner)) continue;
      const [info, props] = await Promise.all([
        query(["xwininfo", "-id", id]),
        query([
          "xprop",
          "-id",
          id,
          "_NET_FRAME_EXTENTS",
          "_NET_WM_WINDOW_TYPE",
          "_NET_WM_STATE",
        ]),
      ]).catch(() => ["", ""]);
      if (
        !/Map State:\s+IsViewable/u.test(info ?? "") ||
        /_NET_WM_STATE_HIDDEN/u.test(props ?? "") ||
        /_NET_WM_WINDOW_TYPE.*= (?!_NET_WM_WINDOW_TYPE_NORMAL)/u.test(
          props ?? "",
        )
      )
        continue;
      const [, w] = info?.match(/^\s*Width:\s+(\d+)/mu) ?? [];
      const [, h] = info?.match(/^\s*Height:\s+(\d+)/mu) ?? [];
      if (!w || !h) continue;
      const [, left, right, top, bottom] =
        props?.match(
          /_NET_FRAME_EXTENTS\(CARDINAL\) = (\d+), (\d+), (\d+), (\d+)/u,
        ) ?? [];
      const frameWidth = Number(left ?? 0) + Number(right ?? 0);
      const frameHeight = Number(top ?? 0) + Number(bottom ?? 0);
      const outerWidth = Number(w) + frameWidth;
      const outerHeight = Number(h) + frameHeight;
      lastSize = `${outerWidth}x${outerHeight}`;
      if (
        outerWidth === width &&
        outerHeight === height &&
        runtime.now() <= deadline
      )
        return;
      if (
        outerWidth >= width * 0.75 &&
        outerHeight >= height * 0.75 &&
        width > frameWidth &&
        height > frameHeight &&
        runtime.now() >= resizeAfter
      ) {
        if (/_NET_WM_STATE_(?:MAXIMIZED|FULLSCREEN)/u.test(props ?? "")) {
          await query([
            "wmctrl",
            "-ir",
            id,
            "-b",
            "remove,maximized_vert,maximized_horz",
          ]).catch(() => "");
          if (props?.includes("_NET_WM_STATE_FULLSCREEN"))
            await query(["wmctrl", "-ir", id, "-b", "remove,fullscreen"]).catch(
              () => "",
            );
        }
        await query([
          "xdotool",
          "windowsize",
          id,
          String(width - frameWidth),
          String(height - frameHeight),
        ]).catch(() => "");
        resizeAfter = runtime.now() + 100;
      }
    }
    await runtime.sleep(Math.min(20, Math.max(0, deadline - runtime.now())));
  }
  throw new Error(
    `Timed out waiting for a visible ${width}x${height} X11 window for PID ${pid} (last visible size: ${lastSize})`,
  );
}

export async function resolveLinuxApp(path: string): Promise<LinuxApp> {
  const resolved = await realpath(path).catch(() => {
    throw new Error(`Linux app path does not exist: ${path}`);
  });
  if (!(await stat(resolved)).isDirectory()) {
    await access(resolved, constants.X_OK);
    return { bundlePath: dirname(resolved), executable: resolved };
  }
  const canExecute = async (filename: string) => {
    const candidate = join(resolved, filename);
    return (
      (await stat(candidate).catch(() => null))?.isFile() &&
      (await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      ))
    );
  };
  for (const name of ["AppRun", basename(resolved)]) {
    if (await canExecute(name))
      return { bundlePath: resolved, executable: join(resolved, name) };
  }
  const entries = (await readdir(resolved)).filter(
    (name) =>
      !/^(?:chrome-sandbox|chrome_crashpad_handler|chrome-wrapper)$/u.test(
        name,
      ),
  );
  const candidates = (
    await Promise.all(
      entries.map(async (name) => ((await canExecute(name)) ? name : null)),
    )
  ).filter((name) => name !== null);
  if (candidates.length !== 1)
    throw new Error(
      `Could not choose a single Linux executable in ${path}; pass the executable path instead`,
    );
  return {
    bundlePath: resolved,
    executable: join(resolved, candidates[0] ?? ""),
  };
}

export async function measureLinuxRun(
  runtime: LinuxRuntime,
  options: Options,
  apps: Record<App, LinuxApp>,
  app: App,
  phase: Phase,
  prime = false,
): Promise<LiveRun | undefined> {
  const cacheDropSucceeded =
    phase === "cold" ? await runtime.dropCaches() : undefined;
  if (cacheDropSucceeded === false)
    console.error(
      `[${app}/cold] Could not drop Linux filesystem caches; this launch is not cache-cold.`,
    );
  const baseline = await runtime.snapshot();
  const existing = baseline.find(({ command, args }) =>
    Object.values(apps).some(
      ({ executable }) =>
        command === executable ||
        args === executable ||
        args.startsWith(`${executable} `),
    ),
  );
  if (existing)
    throw new Error(
      `Quit both packaged apps before benchmarking (found PID ${existing.pid})`,
    );
  const before = new Set(baseline.map(({ pid }) => pid));
  const started = runtime.now();
  const pid = await runtime.spawn(apps[app]);
  const observed = new Map<number, string>();

  function ownedProcesses(processes: LinuxProcess[]) {
    const fresh = processes.filter((record) => !before.has(record.pid));
    const owned = new Set(
      fresh
        .filter(
          (record) =>
            record.session === pid ||
            record.pid === pid ||
            observed.get(record.pid) === record.command,
        )
        .map((record) => record.pid),
    );
    for (let changed = true; changed; ) {
      changed = false;
      for (const record of fresh) {
        if (owned.has(record.ppid) && !owned.has(record.pid)) {
          owned.add(record.pid);
          changed = true;
        }
      }
    }
    return fresh.filter((record) => {
      if (!owned.has(record.pid)) return false;
      observed.set(record.pid, record.command);
      return true;
    });
  }

  async function sample() {
    const processes = await runtime.snapshot();
    const owned = ownedProcesses(processes);
    if (!owned.some((record) => record.pid === pid))
      throw new Error(`Desktop app exited before memory sampling (PID ${pid})`);
    const ownedPids = new Set(owned.map((record) => record.pid));
    const normalized = processes.map((record) =>
      record.pid !== pid &&
      ownedPids.has(record.pid) &&
      !ownedPids.has(record.ppid)
        ? { ...record, ppid: pid }
        : record,
    );
    const { included, excluded } = attributeProcesses(
      normalized,
      [pid],
      before,
      apps[app],
      options.exclude,
      { allowDelta: false },
    );
    const attributable = included.filter((record) => ownedPids.has(record.pid));
    const footprints = new Map<number, MemorySample>();
    await Promise.all(
      attributable.map(async ({ pid: target }) => {
        const smaps = await runtime
          .readMemory(target, "smaps_rollup")
          .then(parseSmapsRollup)
          .catch(() => undefined);
        const memory =
          smaps ??
          (await runtime
            .readMemory(target, "status")
            .then(parseProcStatus)
            .catch(() => undefined));
        if (memory) footprints.set(target, memory);
      }),
    );
    const parents = new Map(
      processes.map((record) => [record.pid, record.ppid]),
    );
    return aggregateMemory(
      attributable.map((record) => ({
        ...record,
        ppid: parents.get(record.pid) ?? record.ppid,
        args: "",
      })),
      excluded.map((record) => ({
        ...record,
        ppid: parents.get(record.pid) ?? record.ppid,
        args: "",
      })),
      footprints,
    );
  }

  async function cleanup() {
    for (let attempt = 0; attempt <= 25; attempt++) {
      const active = ownedProcesses(await runtime.snapshot());
      if (!active.length) return;
      if (attempt === 25)
        throw new Error(
          `Benchmark processes did not exit: ${active.map((record) => record.pid).join(", ")}`,
        );
      for (const record of active)
        runtime.signal(record.pid, attempt < 12 ? "SIGTERM" : "SIGKILL");
      await runtime.sleep(200);
    }
  }

  async function measure() {
    await runtime.waitForWindow(
      pid,
      options.windowWidth,
      options.windowHeight,
      options.startupTimeoutMs,
    );
    const startupMs = runtime.now() - started;
    await runtime.sleep(options.settleMs);
    if (prime) return undefined;
    const idle = await sample();
    if (options.chatHook) {
      await runtime.runChat(options.chatHook, {
        BENCH_APP: app,
        BENCH_APP_PATH: apps[app].bundlePath,
        BENCH_APP_PID: String(pid),
        BENCH_PHASE: phase,
      });
    } else {
      console.error(
        `[${app}/${phase}] Run the same chat workload now; sampling in ${options.chatSettleMs} ms.`,
      );
    }
    await runtime.sleep(options.chatSettleMs);
    const chat = await sample();
    return { app, phase, startupMs, cacheDropSucceeded, idle, chat };
  }

  return measure().then(
    async (run) => {
      await cleanup();
      return run;
    },
    async (error: unknown) => {
      await cleanup().catch((cleanupError: unknown) => {
        console.error("Desktop benchmark cleanup failed:", cleanupError);
      });
      throw error;
    },
  );
}

function createRuntime(): LinuxRuntime {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DISPLAY: process.env.DISPLAY || ":0",
    LC_ALL: "C",
    GDK_BACKEND: "x11",
  };
  delete env.WAYLAND_DISPLAY;
  const command = async (args: string[], timeout = 30_000) => {
    const proc = Bun.spawn(args, {
      env,
      timeout,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (exit !== 0)
      throw new Error(
        `${args[0]} exited with ${exit}${stderr ? `: ${stderr.trim()}` : ""}`,
      );
    return stdout;
  };
  const clock = {
    sleep: (ms: number) => Bun.sleep(ms),
    now: () => performance.now(),
  };
  const uid = String(userInfo().uid);
  return {
    ...clock,
    snapshot: async () =>
      parseLinuxProcesses(
        await command([
          "ps",
          "-U",
          uid,
          "-ww",
          "-o",
          "pid=,ppid=,sess=,rss=,state=,comm=",
        ]),
        (pid) =>
          Promise.all([
            readlink(`/proc/${pid}/exe`).catch(() => ""),
            readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
          ]),
      ),
    spawn: ({ executable }) =>
      new Promise((resolve, reject) => {
        const child = spawn(executable, [], {
          detached: true,
          env,
          stdio: "ignore",
        });
        child.once("error", reject);
        child.once("spawn", () => {
          const pid = child.pid;
          if (pid === undefined)
            reject(new Error(`Failed to launch ${executable}`));
          else resolve(pid);
        });
      }),
    waitForWindow: (...args) =>
      waitForX11Window({ ...clock, command }, ...args),
    readMemory: (pid, filename) => readFile(`/proc/${pid}/${filename}`, "utf8"),
    dropCaches: () =>
      command([
        "sudo",
        "-n",
        "sh",
        "-c",
        "sync && echo 3 > /proc/sys/vm/drop_caches",
      ]).then(
        () => true,
        () => false,
      ),
    runChat: async (hook, hookEnv) => {
      const child = Bun.spawn(["/bin/sh", "-c", hook], {
        env: { ...env, ...hookEnv },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        timeout: 180_000,
      });
      const exit = await child.exited;
      if (exit !== 0) throw new Error(`Chat hook exited with ${exit}`);
    },
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    },
  };
}

export async function measureOnLinux(options: Options) {
  if (process.platform !== "linux")
    throw new Error("Live Linux runs require Linux");
  if (!options.electronApp || !options.tauriApp)
    throw new Error("Both --electron-app and --tauri-app are required");
  const [electron, tauri] = await Promise.all([
    resolveLinuxApp(options.electronApp),
    resolveLinuxApp(options.tauriApp),
  ]);
  if (
    (await realpath(electron.executable)) === (await realpath(tauri.executable))
  )
    throw new Error("Provide two distinct packaged apps");
  for (const tool of ["ps", "wmctrl", "xwininfo", "xprop", "xdotool"]) {
    if (!Bun.which(tool))
      throw new Error(`Linux X11 benchmarking requires ${tool} on PATH`);
  }
  const runtime = createRuntime();
  const bundles = { electron, tauri };
  const runs: LiveRun[] = [];
  let lastApp: App | undefined;
  for (const { app, phase } of schedule(options)) {
    if (phase === "warm" && lastApp !== app) {
      console.error(`[${app}/warm] Priming the app and file cache`);
      await measureLinuxRun(runtime, options, bundles, app, "warm", true);
    }
    console.error(`[${app}/${phase}] Measuring startup, idle and chat`);
    const run = await measureLinuxRun(runtime, options, bundles, app, phase);
    if (run) runs.push(run);
    lastApp = app;
  }
  return { runs, host: { linux: release(), architecture: machine() }, bundles };
}
