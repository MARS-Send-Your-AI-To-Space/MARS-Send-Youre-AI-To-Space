import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOptions } from "./cli";

const cli = join(import.meta.dir, "cli.ts");

async function execute(args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

test("parses defaults, dimensions, timing, paired paths, hook and exclusions", () => {
  expect(parseOptions(["--dry-run"])).toMatchObject({
    coldRuns: 5,
    warmRuns: 5,
    windowWidth: 1280,
    windowHeight: 800,
  });
  expect(
    parseOptions([
      "--electron-app",
      "/My Apps/E.app",
      "--tauri-app",
      "/My Apps/T.app",
      "--cold-runs",
      "2",
      "--warm-runs",
      "0",
      "--output",
      "report",
      "--window-width",
      "1111",
      "--window-height",
      "888",
      "--settle-ms",
      "20",
      "--chat-settle-ms",
      "10",
      "--startup-timeout-ms",
      "600",
      "--chat-hook",
      "echo sample",
      "--exclude",
      "custom",
      "--exclude",
      "other",
      "--interleave",
    ]),
  ).toMatchObject({
    electronApp: "/My Apps/E.app",
    tauriApp: "/My Apps/T.app",
    coldRuns: 2,
    warmRuns: 0,
    output: "report",
    windowWidth: 1111,
    windowHeight: 888,
    settleMs: 20,
    chatSettleMs: 10,
    startupTimeoutMs: 600,
    chatHook: "echo sample",
    exclude: ["custom", "other"],
    interleave: true,
  });
  expect(parseOptions(["--dry-run", "--manual-chat"]).chatSettleMs).toBe(
    30_000,
  );
});

test("rejects malformed flags, missing input and a missing chat workload", () => {
  expect(() => parseOptions(["--unknown"])).toThrow("Unknown option");
  expect(() => parseOptions(["--output", "--dry-run"])).toThrow(
    "Missing value",
  );
  expect(() => parseOptions(["--dry-run", "--cold-runs", "1.5"])).toThrow(
    "requires an integer",
  );
  expect(() =>
    parseOptions(["--dry-run", "--cold-runs", "0", "--warm-runs", "0"]),
  ).toThrow("At least one");
  expect(() => parseOptions(["--fixture", "sample.json"])).toThrow(
    "requires --dry-run",
  );
  expect(() => parseOptions(["--manual-chat"])).toThrow(
    "Both --electron-app and --tauri-app",
  );
  expect(() =>
    parseOptions(["--electron-app", "a", "--tauri-app", "b"]),
  ).toThrow("Choose --chat-hook");
  expect(() =>
    parseOptions(["--dry-run", "--manual-chat", "--chat-hook", "a"]),
  ).toThrow("Choose either");
});

test("dry-run writes a JSON report and Markdown summary without macOS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desktop-bench-test-"));
  try {
    const stem = join(directory, "reports", "dry");
    const output = await execute(["--dry-run", "--output", `${stem}.json`]);
    expect(output).toEqual({
      status: 0,
      stdout: `Wrote ${stem}.json and ${stem}.md\n`,
      stderr: "",
    });
    const report = await Bun.file(`${stem}.json`).json();
    expect(report).toMatchObject({
      mode: "fixture",
      gate: { passed: true },
      electron: { cold: { count: 5 }, warm: { count: 5 } },
      tauri: { idlePhysical: { count: 10 }, idleRss: { count: 10 } },
    });
    expect(report.runs).toHaveLength(20);
    const markdown = await Bun.file(`${stem}.md`).text();
    expect(markdown).toContain("not a fresh Mac measurement");
    expect(markdown).toContain("Idle physical footprint (MiB)");
    expect(markdown).toContain("Idle RSS (MiB)");
    expect(markdown).toContain("Overall gate: PASS");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("custom fixture drives actual statistics and invalid/empty fixture fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desktop-bench-fixture-"));
  try {
    const fixture = join(directory, "fixture.json");
    const output = join(directory, "summary");
    const args = [
      "--dry-run",
      "--fixture",
      fixture,
      "--output",
      `${output}.md`,
    ];
    const sample = {
      phase: "cold",
      startupMs: 100,
      idle: { physicalBytes: 100, rssBytes: 100 },
      chat: { physicalBytes: 110, rssBytes: 120 },
    };
    await writeFile(
      fixture,
      JSON.stringify({
        runs: [
          { ...sample, app: "electron" },
          { ...sample, app: "tauri", startupMs: 80 },
        ],
      }),
    );
    const original = await Bun.file(fixture).text();
    expect((await execute([...args.slice(0, -1), fixture])).stderr).toContain(
      "preserve the fixture",
    );
    expect(await Bun.file(fixture).text()).toBe(original);
    expect((await execute(args)).status).toBe(0);
    expect(await Bun.file(`${output}.json`).json()).toMatchObject({
      electron: { cold: { count: 1 }, warm: null },
      gate: { passed: false },
    });
    expect(await Bun.file(`${output}.md`).text()).toContain(
      "Overall gate: FAIL",
    );
    await writeFile(fixture, '{"runs":[]}');
    const error = await execute(args);
    expect(error.status).toBe(1);
    expect(error.stderr).toContain("at least 1");
    await writeFile(
      fixture,
      JSON.stringify({ runs: [{ ...sample, app: "other" }] }),
    );
    expect((await execute(args)).stderr).toContain("Invalid enum value");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("help succeeds and live mode selects the driver by platform", async () => {
  expect(await execute(["--help"])).toMatchObject({
    status: 0,
    stdout: expect.stringContaining("Usage:"),
  });
  if (process.platform !== "darwin") {
    expect(
      await execute([
        "--electron-app",
        "A.app",
        "--tauri-app",
        "B.app",
        "--manual-chat",
      ]),
    ).toMatchObject({
      status: 1,
      stderr: expect.stringContaining(
        process.platform === "linux"
          ? "Linux app path does not exist:"
          : "Live runs require macOS",
      ),
    });
  }
});
