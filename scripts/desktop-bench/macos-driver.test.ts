import { expect, test } from "bun:test";
import { parseOptions } from "./cli";
import type { Runtime } from "./macos-driver";
import { measureRun, schedule } from "./macos-driver";

const electron = {
  bundlePath: "/Benchmark/Electron.app",
  bundleId: "com.mars.electron",
  executable: "/Benchmark/Electron.app/Contents/MacOS/Electron",
};
const tauri = {
  bundlePath: "/Benchmark/Tauri.app",
  bundleId: "com.mars.tauri",
  executable: "/Benchmark/Tauri.app/Contents/MacOS/Tauri",
};
const options = parseOptions([
  "--dry-run",
  "--settle-ms",
  "5",
  "--chat-settle-ms",
  "8",
  "--chat-hook",
  "./sample",
]);

function simulation({
  missingFootprint = false,
  linger = false,
  failWindow = false,
} = {}) {
  const events: string[] = [];
  let active = false;
  let now = 12;
  let chatting = false;
  const runtime: Runtime = {
    uid: 501,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      events.push(`sleep ${ms}`);
    },
    spawn: (executable) => {
      expect(executable).toBe(tauri.executable);
      active = true;
      events.push("spawn");
      return 10;
    },
    waitForWindow: async (pid, width, height, timeout) => {
      expect([pid, width, height, timeout]).toEqual([10, 1280, 800, 30_000]);
      events.push("window");
      now += 100;
      if (failWindow) throw new Error("window timeout");
    },
    signal: (pid, signal) => {
      events.push(`${signal} ${pid}`);
      if (pid === 10) active = false;
    },
    command: async (args, config) => {
      switch (args[0]) {
        case "/usr/bin/sudo":
          expect(args).toEqual(["/usr/bin/sudo", "-n", "/usr/sbin/purge"]);
          events.push("purge");
          return "";
        case "/bin/ps":
          expect(args.slice(1, 5)).toEqual(["-xww", "-U", "501", "-o"]);
          if (args.at(-1) === "pid=,args=") {
            return active
              ? "11 bun run workbench.ts --private=unlogged\n15 ollama"
              : "15 ollama";
          }
          events.push("snapshot");
          return [
            "2 1 901 WebKitGPUProcess",
            "15 1 1024 ollama",
            "16 15 1024 unrelated",
            ...(active
              ? [
                  `10 1 100 ${tauri.executable}`,
                  "11 10 200 bun",
                  "12 1 300 WebKitWebProcess",
                ]
              : linger && events.includes("spawn")
                ? ["12 1 300 WebKitWebProcess"]
                : []),
          ].join("\n");
        case "/usr/bin/top":
          events.push("top");
          return `PID MEM\n10 ${chatting ? 20 : 10}M\n11 5M\n15 5G\n`;
        case "/usr/bin/footprint":
          expect(args.at(-1)).toBe("12");
          events.push("footprint");
          return "missing";
        case "/usr/bin/vmmap":
          expect(args.at(-1)).toBe("12");
          events.push("vmmap");
          return missingFootprint ? "" : "Physical footprint: 2 MB";
        case "/bin/sh":
          expect(args).toEqual(["/bin/sh", "-c", "./sample"]);
          expect(config?.env).toMatchObject({
            BENCH_APP: "tauri",
            BENCH_APP_PATH: tauri.bundlePath,
            BENCH_APP_PID: "10",
          });
          events.push("hook");
          chatting = true;
          return "";
        default:
          throw new Error(`Unexpected command: ${args[0]}`);
      }
    },
  };
  return { runtime, events };
}

test("cold benchmark times only launch-to-window, samples idle/chat and excludes the model", async () => {
  const { runtime, events } = simulation();
  const run = await measureRun(
    runtime,
    options,
    { electron, tauri },
    "tauri",
    "cold",
  );
  expect(events).toEqual([
    "purge",
    "snapshot",
    "spawn",
    "window",
    "sleep 5",
    "snapshot",
    "top",
    "footprint",
    "vmmap",
    "hook",
    "sleep 8",
    "snapshot",
    "top",
    "footprint",
    "vmmap",
    "snapshot",
    "SIGTERM 10",
    "SIGTERM 11",
    "sleep 200",
    "snapshot",
  ]);
  const mib = 1024 ** 2;
  expect(run).toMatchObject({
    app: "tauri",
    phase: "cold",
    startupMs: 100,
    idle: {
      physicalBytes: 17 * mib,
      rssBytes: 600 * 1024,
      processes: [
        { pid: 10, category: "main", source: "top" },
        { pid: 11, category: "workbench", args: "" },
        {
          pid: 12,
          category: "webkit",
          attribution: "launch-delta",
          source: "vmmap",
        },
      ],
      excluded: [{ pid: 15 }, { pid: 16 }],
    },
    chat: { physicalBytes: 27 * mib },
  });
});

test("priming is untimed in the report and warm runs do not purge", async () => {
  const { runtime, events } = simulation();
  expect(
    await measureRun(
      runtime,
      options,
      { electron, tauri },
      "tauri",
      "warm",
      true,
    ),
  ).toBeUndefined();
  expect(events).not.toContain("purge");
  expect(events).not.toContain("top");
  expect(events).not.toContain("hook");
  expect(events).toContain("SIGTERM 10");
});

test("fails closed on missing footprint or a missing window and cleans up owned PIDs", async () => {
  for (const [configuration, error] of [
    [{ missingFootprint: true }, "No physical footprint for PID 12"],
    [{ failWindow: true }, "window timeout"],
  ] as const) {
    const { runtime, events } = simulation(configuration);
    await expect(
      measureRun(runtime, options, { electron, tauri }, "tauri", "warm"),
    ).rejects.toThrow(error);
    expect(events).toContain("SIGTERM 10");
    expect(events).not.toContain("hook");
  }
});

test("does not signal inferred WebKit PIDs that outlive the process tree", async () => {
  const { runtime, events } = simulation({ linger: true });
  await expect(
    measureRun(runtime, options, { electron, tauri }, "tauri", "warm"),
  ).rejects.toThrow("Attributed processes did not exit: 12");
  expect(events).not.toContain("SIGTERM 12");
  expect(events).not.toContain("SIGKILL 12");
});

test("interleaves alternating cold/warm blocks while preserving run counts", () => {
  const label = ({ app, phase }: ReturnType<typeof schedule>[number]) =>
    `${app}:${phase}`;
  expect(
    schedule({ interleave: true, coldRuns: 2, warmRuns: 1 }).map(label),
  ).toEqual([
    "electron:cold",
    "electron:warm",
    "tauri:cold",
    "tauri:warm",
    "tauri:cold",
    "electron:cold",
  ]);
  expect(
    schedule({ interleave: false, coldRuns: 1, warmRuns: 1 }).map(label),
  ).toEqual(["electron:cold", "electron:warm", "tauri:cold", "tauri:warm"]);
});
