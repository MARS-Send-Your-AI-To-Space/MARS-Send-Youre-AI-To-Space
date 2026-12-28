import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { measureOnLinux } from "./linux-driver";
import { measureOnMac, schedule } from "./macos-driver";
import { makeReport, renderMarkdown } from "./report";
import type { Options, RunResult } from "./types";

const USAGE = `Usage: bun scripts/desktop-bench/cli.ts [options]

  --electron-app PATH       Packaged Electron .app or Linux executable/directory
  --tauri-app PATH          Packaged Rust/Tauri .app or Linux executable/directory
  --cold-runs N             Cold launches per app (default 5; attempts to purge filesystem caches)
  --warm-runs N             Warm launches per app (default 5)
  --output PATH             Output stem for .json and .md (default desktop-bench-results)
  --window-width N          Target outer window width (default 1280)
  --window-height N         Target outer window height (default 800)
  --startup-timeout-ms N    Window timeout (default 30000)
  --settle-ms N             Wait before idle memory (default 5000)
  --chat-hook COMMAND       Run the same chat workload through /bin/sh in each run
  --manual-chat             Prompt an operator to run the chat workload instead
  --chat-settle-ms N        Wait after hook/prompt (default 3000 hook; 30000 manual)
  --exclude NAME            Extra executable basename to exclude (repeatable)
  --interleave              Alternate Electron/Tauri blocks between rounds
  --dry-run                 Use synthetic samples; no platform commands
  --fixture PATH            With --dry-run, read fixture JSON instead
  --help                    Show this help
`;

const integers = {
  "--cold-runs": ["coldRuns", 0],
  "--warm-runs": ["warmRuns", 0],
  "--window-width": ["windowWidth", 1],
  "--window-height": ["windowHeight", 1],
  "--settle-ms": ["settleMs", 0],
  "--chat-settle-ms": ["chatSettleMs", 0],
  "--startup-timeout-ms": ["startupTimeoutMs", 1],
} as const;

const strings = {
  "--electron-app": "electronApp",
  "--tauri-app": "tauriApp",
  "--output": "output",
  "--chat-hook": "chatHook",
  "--fixture": "fixture",
} as const;

const switches = {
  "--manual-chat": "manualChat",
  "--interleave": "interleave",
  "--dry-run": "dryRun",
  "--help": "help",
} as const;

export function parseOptions(args: readonly string[]): Options {
  const options: Options = {
    coldRuns: 5,
    warmRuns: 5,
    output: "desktop-bench-results",
    windowWidth: 1280,
    windowHeight: 800,
    settleMs: 5000,
    chatSettleMs: 3000,
    startupTimeoutMs: 30_000,
    manualChat: false,
    interleave: false,
    exclude: [],
    dryRun: false,
    help: false,
  };
  let explicitChatSettle = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index] ?? "";
    if (Object.hasOwn(switches, flag)) {
      options[switches[flag as keyof typeof switches]] = true;
      continue;
    }
    const numberFlag = Object.hasOwn(integers, flag);
    const stringFlag = Object.hasOwn(strings, flag);
    if (!numberFlag && !stringFlag && flag !== "--exclude")
      throw new Error(`Unknown option: ${flag}`);
    const value = args[++index];
    if (!value?.trim() || value.startsWith("--"))
      throw new Error(`Missing value for ${flag}`);
    if (numberFlag) {
      const [key, min] = integers[flag as keyof typeof integers];
      const number = Number(value);
      if (
        !/^\d+$/u.test(value) ||
        !Number.isSafeInteger(number) ||
        number < min ||
        number > 2_147_483_647
      ) {
        throw new Error(
          `${flag} requires an integer between ${min} and 2147483647`,
        );
      }
      options[key] = number;
      if (key === "chatSettleMs") explicitChatSettle = true;
    } else if (flag === "--exclude") {
      options.exclude.push(value);
    } else {
      options[strings[flag as keyof typeof strings]] = value;
    }
  }
  if (options.help) return options;
  if (!options.coldRuns && !options.warmRuns)
    throw new Error("At least one cold or warm run is required");
  if (options.fixture && !options.dryRun)
    throw new Error("--fixture requires --dry-run");
  if (options.chatHook && options.manualChat)
    throw new Error("Choose either --chat-hook or --manual-chat");
  if (!options.dryRun && (!options.electronApp || !options.tauriApp)) {
    throw new Error(
      "Both --electron-app and --tauri-app are required for live measurements",
    );
  }
  if (!options.dryRun && !options.chatHook && !options.manualChat) {
    throw new Error(
      "Choose --chat-hook COMMAND or --manual-chat to measure a real chat workload",
    );
  }
  if (options.manualChat && !explicitChatSettle) options.chatSettleMs = 30_000;
  return options;
}

const memory = z.object({
  physicalBytes: z.number().int().nonnegative().safe(),
  rssBytes: z.number().int().nonnegative().safe(),
  pssBytes: z.number().int().nonnegative().safe().optional(),
  privateBytes: z.number().int().nonnegative().safe().optional(),
});
const fixtureSchema = z.object({
  runs: z
    .array(
      z.object({
        app: z.enum(["electron", "tauri"]),
        phase: z.enum(["cold", "warm"]),
        startupMs: z.number().finite().nonnegative(),
        cacheDropSucceeded: z.boolean().optional(),
        idle: memory,
        chat: memory,
      }),
    )
    .nonempty(),
});

function syntheticRuns(options: Options): RunResult[] {
  const mib = 1024 ** 2;
  return schedule(options).map(({ app, phase }, index) => {
    const electron = app === "electron";
    const variation = index % 5;
    return {
      app,
      phase,
      startupMs:
        (phase === "cold" ? (electron ? 1274 : 994) : electron ? 247 : 205) +
        variation,
      idle: {
        physicalBytes: ((electron ? 500 : 380) + variation) * mib,
        rssBytes: ((electron ? 590 : 440) + variation) * mib,
      },
      chat: {
        physicalBytes: ((electron ? 530 : 410) + variation) * mib,
        rssBytes: ((electron ? 620 : 470) + variation) * mib,
      },
    };
  });
}

export async function runCli(args: readonly string[]): Promise<void> {
  const options = parseOptions(args);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const report = options.dryRun
    ? makeReport(
        options.fixture
          ? fixtureSchema.parse(await Bun.file(options.fixture).json()).runs
          : syntheticRuns(options),
        options,
        { mode: "fixture" },
      )
    : await measureLive(options).then(({ runs, host, bundles }) =>
        makeReport(runs, options, { mode: "live", host, bundles }),
      );
  const stem = resolve(options.output.replace(/\.(?:json|md)$/iu, ""));
  if (options.fixture) {
    const input = await stat(options.fixture);
    for (const path of [`${stem}.json`, `${stem}.md`]) {
      const output = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (output && input.dev === output.dev && input.ino === output.ino)
        throw new Error("Choose a different --output to preserve the fixture");
    }
  }
  await mkdir(dirname(stem), { recursive: true });
  await Promise.all([
    writeFile(`${stem}.json`, `${JSON.stringify(report, null, 2)}\n`),
    writeFile(`${stem}.md`, renderMarkdown(report)),
  ]);
  console.log(`Wrote ${stem}.json and ${stem}.md`);
}

function measureLive(options: Options) {
  if (process.platform === "darwin") return measureOnMac(options);
  if (process.platform === "linux") return measureOnLinux(options);
  throw new Error(
    "Live runs require macOS or Linux; use --dry-run on this platform",
  );
}

if (import.meta.main) {
  await runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
