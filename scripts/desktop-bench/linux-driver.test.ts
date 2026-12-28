import { expect, test } from "bun:test";
import { parseOptions } from "./cli";
import {
  type LinuxRuntime,
  measureLinuxRun,
  parseLinuxProcesses,
  waitForX11Window,
} from "./linux-driver";
import { parseProcStatus, parseSmapsRollup } from "./memory";
import { makeReport, renderMarkdown } from "./report";

const electron = { bundlePath: "/Electron", executable: "/Electron/mars" };
const tauri = { bundlePath: "/Tauri", executable: "/Tauri/mars" };
const options = parseOptions([
  "--dry-run",
  "--chat-hook",
  "./sample",
  "--settle-ms",
  "5",
  "--chat-settle-ms",
  "8",
]);

const rollup =
  "Rss: 80 kB\nPss: 60 kB\nPrivate_Clean: 12 kB\nPrivate_Dirty: 28 kB\n";
const status = "VmRSS: 70 kB\nRssAnon: 30 kB\nRssFile: 40 kB\n";

test("parses Linux memory and does not invent PSS or substitute RSS for private memory", () => {
  expect(parseSmapsRollup(rollup)).toEqual({
    rssBytes: 80 * 1024,
    pssBytes: 60 * 1024,
    physicalBytes: 40 * 1024,
    privateBytes: 40 * 1024,
    source: "smaps_rollup",
  });
  expect(parseProcStatus(status)).toEqual({
    rssBytes: 70 * 1024,
    physicalBytes: 30 * 1024,
    privateBytes: 30 * 1024,
    source: "proc_status",
  });
  expect(parseSmapsRollup("")).toBeUndefined();
  expect(
    parseSmapsRollup(rollup.replace("Pss: 60 kB", "Pss_Anon: 60 kB")),
  ).toBeUndefined();
  expect(parseProcStatus("VmRSS: 70 kB")).toBeUndefined();
});

test("reads full executable names from /proc and ignores zombies", async () => {
  expect(
    await parseLinuxProcesses(
      "12 10 10 300 S WebKitWebProces\n13 10 10 0 Z dead\n14 10 10 200 S native",
      async (pid) => {
        if (pid === 12)
          return [
            "/usr/lib/webkit2gtk/WebKitWebProcess",
            "/usr/lib/webkit2gtk/WebKitWebProcess\0--test",
          ];
        return ["", "/opt/native\0--flag"];
      },
    ),
  ).toEqual([
    {
      pid: 12,
      ppid: 10,
      session: 10,
      rssKiB: 300,
      command: "/usr/lib/webkit2gtk/WebKitWebProcess",
      args: "/usr/lib/webkit2gtk/WebKitWebProcess --test",
    },
    {
      pid: 14,
      ppid: 10,
      session: 10,
      rssKiB: 200,
      command: "/opt/native",
      args: "/opt/native --flag",
    },
  ]);
});

function simulation({
  failWindow = false,
  dropFails = false,
  fallback = false,
  linger = false,
  missingMemory = false,
} = {}) {
  const events: string[] = [];
  const active = new Set<number>();
  let now = 0;
  const runtime: LinuxRuntime = {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    spawn: async (app) => {
      expect(app).toEqual(tauri);
      for (const pid of [10, 11, 12, 13, 14, 15, 16, 17]) active.add(pid);
      return 10;
    },
    waitForWindow: async (...args) => {
      expect(args).toEqual([10, 1280, 800, 30_000]);
      if (failWindow) throw new Error("window timeout");
      now += 100;
    },
    snapshot: async () =>
      [
        [10, 1, 10, tauri.executable, ""],
        [11, 10, 10, "/usr/bin/bun", "bun run workbench.ts"],
        [12, 10, 10, "/usr/lib/WebKitWebProcess", ""],
        [13, 1, 10, "/usr/lib/WebKitNetworkProcess", ""],
        [14, 12, 10, "/usr/lib/WebKitGPUProcess", ""],
        [15, 10, 10, "/opt/llama-server", ""],
        [16, 15, 10, "model-child", ""],
        [17, 11, 10, "native", ""],
        [20, 1, 20, "/usr/bin/ollama", ""],
        [21, 1, 21, "/usr/lib/WebKitWebProcess", ""],
      ].flatMap(([pid, ppid, session, command, args]) =>
        active.has(Number(pid)) || Number(pid) >= 20
          ? [
              {
                pid: Number(pid),
                ppid: Number(ppid),
                session: Number(session),
                command: String(command),
                args: String(args),
                rssKiB: 1,
              },
            ]
          : [],
      ),
    readMemory: async (pid, name) => {
      expect(pid).not.toBeGreaterThan(17);
      expect([15, 16]).not.toContain(pid);
      events.push(`memory ${pid} ${name}`);
      if (missingMemory && pid === 12) return "";
      return name === "smaps_rollup"
        ? fallback && pid === 12
          ? ""
          : rollup
        : status;
    },
    dropCaches: async () => {
      events.push("drop");
      return !dropFails;
    },
    runChat: async (hook, env) => {
      expect(hook).toBe("./sample");
      expect(env).toMatchObject({ BENCH_APP: "tauri", BENCH_APP_PID: "10" });
      events.push("chat");
    },
    signal: (pid, signal) => {
      events.push(`${signal} ${pid}`);
      if (!linger || pid !== 17 || signal === "SIGKILL") active.delete(pid);
    },
  };
  return { runtime, events };
}

test("times visible window, samples the whole app, and cleans up only its processes", async () => {
  const { runtime, events } = simulation({ linger: true });
  const run = await measureLinuxRun(
    runtime,
    options,
    { electron, tauri },
    "tauri",
    "cold",
  );
  expect(run).toMatchObject({
    startupMs: 100,
    cacheDropSucceeded: true,
    idle: {
      rssBytes: 6 * 80 * 1024,
      pssBytes: 6 * 60 * 1024,
      privateBytes: 6 * 40 * 1024,
      physicalBytes: 6 * 40 * 1024,
      excluded: [{ pid: 15 }, { pid: 16 }, { pid: 20 }],
      categories: { webkit: { pssBytes: 3 * 60 * 1024 } },
    },
  });
  expect(run?.idle.processes.map(({ category }) => category).sort()).toEqual([
    "child",
    "main",
    "webkit",
    "webkit",
    "webkit",
    "workbench",
  ]);
  expect(run?.idle.processes.every(({ args }) => args === "")).toBe(true);
  expect(events[0]).toBe("drop");
  expect(events).toContain("chat");
  expect(events).toContain("SIGTERM 15");
  expect(events).toContain("SIGKILL 17");
  expect(events).not.toContain("SIGTERM 20");
  expect(events).not.toContain("SIGTERM 21");
});

test("records cold cache failure and leaves whole-tree PSS unavailable on status fallback", async () => {
  const { runtime } = simulation({ dropFails: true, fallback: true });
  const run = await measureLinuxRun(
    runtime,
    options,
    { electron, tauri },
    "tauri",
    "cold",
  );
  expect(run).toMatchObject({
    cacheDropSucceeded: false,
    idle: { rssBytes: 470 * 1024, privateBytes: 230 * 1024 },
  });
  expect(run?.idle.pssBytes).toBeUndefined();
  expect(run?.idle.processes.find(({ pid }) => pid === 12)?.source).toBe(
    "proc_status",
  );
});

test("primes without cache drop or sampling and cleans up after window or memory errors", async () => {
  const { runtime, events } = simulation();
  expect(
    await measureLinuxRun(
      runtime,
      options,
      { electron, tauri },
      "tauri",
      "warm",
      true,
    ),
  ).toBeUndefined();
  expect(events).toContain("SIGTERM 10");
  expect(events).not.toContain("drop");
  expect(events.some((event) => event.startsWith("memory"))).toBe(false);
  for (const [config, error] of [
    [{ failWindow: true }, "window timeout"],
    [{ missingMemory: true }, "No physical footprint for PID 12"],
  ] as const) {
    const { runtime, events } = simulation(config);
    await expect(
      measureLinuxRun(runtime, options, { electron, tauri }, "tauri", "warm"),
    ).rejects.toThrow(error);
    expect(events).toContain("SIGTERM 10");
    expect(events).not.toContain("chat");
  }
});

test("resizes a small restored window to confirmed outer dimensions and times out if none appears", async () => {
  let now = 0;
  const events: string[][] = [];
  const command = async (args: string[]) => {
    events.push(args);
    switch (args[0]) {
      case "wmctrl":
        return "0x01 0 100 host Other\n0x03 0 10 host MARS · Local account\n0x02 0 10 host MARS";
      case "xprop":
        return "_NET_FRAME_EXTENTS(CARDINAL) = 5, 5, 20, 5\n_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL";
      default:
        return `Width: ${now >= 40 ? 1270 : 800}\nHeight: ${now >= 40 ? 775 : 550}\nMap State: ${now ? "IsViewable" : "IsUnMapped"}`;
    }
  };
  const runtime = {
    command,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  await waitForX11Window(runtime, 10, 1280, 800, 200);
  expect(events).toContainEqual([
    "xdotool",
    "windowsize",
    "0x02",
    "1270",
    "775",
  ]);
  expect(events.flat()).not.toContain("0x03");
  expect(now).toBeGreaterThanOrEqual(40);
  await expect(waitForX11Window(runtime, 1000, 1280, 800, 100)).rejects.toThrow(
    "Timed out",
  );
});

test("failed cache drops cannot skew the cold median or pass a paired gate", () => {
  const memory = { physicalBytes: 1, rssBytes: 1 };
  const cold = { phase: "cold", idle: memory, chat: memory } as const;
  const report = makeReport(
    [
      { ...cold, app: "electron", startupMs: 100, cacheDropSucceeded: true },
      { ...cold, app: "tauri", startupMs: 80, cacheDropSucceeded: true },
      { ...cold, app: "tauri", startupMs: 10, cacheDropSucceeded: false },
    ],
    options,
    { mode: "fixture" },
  );
  expect(report.tauri.cold?.median).toBe(80);
  expect(report.gate.cold.passed).toBeNull();
});

test("renders every launch including slow outliers and Linux memory details", async () => {
  const { runtime } = simulation({ dropFails: true });
  const run = await measureLinuxRun(
    runtime,
    options,
    { electron, tauri },
    "tauri",
    "cold",
  );
  if (!run) throw new Error("missing measured run");
  const markdown = renderMarkdown(
    makeReport([run, { ...run, phase: "warm", startupMs: 23_456 }], options, {
      mode: "live",
      host: { linux: "6.8", architecture: "x86_64" },
    }),
  );
  expect(markdown).toContain("Linux 6.8");
  expect(markdown).toContain("Idle PSS (MiB)");
  expect(markdown).toContain("## Individual launches");
  expect(markdown).toContain("| 1 | tauri | cold | 100.0 |");
  expect(markdown).toContain("| 2 | tauri | warm | 23456.0 |");
  expect(markdown).toContain("Not dropped");
});
