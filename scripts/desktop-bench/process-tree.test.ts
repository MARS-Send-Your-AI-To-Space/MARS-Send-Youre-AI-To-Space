import { expect, test } from "bun:test";
import { attributeProcesses, parseProcesses } from "./process-tree";
import type { ProcessRecord } from "./types";

const identity = {
  bundlePath: "/Applications/Tauri MARS.app",
  bundleId: "com.mars.shell.tauri",
};
const other = {
  bundlePath: "/Applications/Other.app",
  bundleId: "com.other.client",
};
const line = (
  pid: number,
  ppid: number,
  command: string,
  args = command,
): ProcessRecord => ({ pid, ppid, rssKiB: 100, command, args });

test("parses combined ps and split columns with executable paths containing spaces", () => {
  const app = `${identity.bundlePath}/Contents/MacOS/MARS`;
  expect(
    parseProcesses(` 100 1 2048 ${app} ${app} --test
  102 100 800 bun bun run workbench.ts
invalid`),
  ).toEqual([
    { pid: 100, ppid: 1, rssKiB: 2048, command: app, args: `${app} --test` },
    {
      pid: 102,
      ppid: 100,
      rssKiB: 800,
      command: "bun",
      args: "bun run workbench.ts",
    },
  ]);
  expect(
    parseProcesses(`100 1 2048 ${app}`, "100 MARS --test")[0],
  ).toMatchObject({ command: app, args: "MARS --test" });
  expect(parseProcesses("")).toEqual([]);
});

test("collects descendants and attributes launchd WebKit helpers by bundle, ID and delta", () => {
  const records = [
    line(100, 1, `${identity.bundlePath}/Contents/MacOS/MARS`),
    line(101, 100, "bun", "bun run /opt/workbench/index.js"),
    line(102, 101, "native-child"),
    line(103, 100, "com.apple.WebKit.WebContent"),
    line(
      105,
      1,
      "com.apple.WebKit.WebContent",
      `WebContent --framework ${identity.bundlePath}/Contents/MacOS`,
    ),
    line(
      106,
      1,
      "WebKitNetworkProcess",
      "WebKitNetworkProcess --client-identifier=com.mars.shell.tauri",
    ),
    line(107, 1, "WebKitGPUProcess"),
    line(108, 1, "com.apple.WebKit.GPU"),
    line(
      109,
      1,
      "WebKitNetworkProcess",
      "WebKitNetworkProcess --client-identifier=com.foreign.browser",
    ),
    line(
      110,
      1,
      "WebKitWebProcess",
      "WebKitWebProcess /Applications/Other.app/Contents/MacOS",
    ),
    line(111, 8, "WebKitWebProcess"),
    line(112, 107, "native-helper"),
    line(113, 1, "unrelated"),
  ];
  const before = new Set([105, 106, 108]);
  const tree = attributeProcesses(records, [100], before, identity, [], {
    otherBundles: [other],
  });
  expect(
    tree.included.map(({ pid, category, attribution }) => [
      pid,
      category,
      attribution,
    ]),
  ).toEqual([
    [100, "main", "root"],
    [101, "workbench", "descendant"],
    [102, "child", "descendant"],
    [103, "webkit", "descendant"],
    [105, "webkit", "bundle"],
    [106, "webkit", "bundle"],
    [107, "webkit", "launch-delta"],
    [112, "child", "descendant"],
  ]);
  expect(
    attributeProcesses(records, [100], before, identity, [], {
      allowDelta: false,
    }).included.map((record) => record.pid),
  ).toEqual([100, 101, 102, 103, 105, 106]);
  expect(attributeProcesses([], [100], before, identity)).toEqual({
    included: [],
    excluded: [],
  });
});

test("excludes named local model servers and all descendants under both app and launchd", () => {
  const records = [
    line(1, 0, "launchd"),
    line(10, 1, "MARS"),
    line(11, 10, "/opt/llama-server"),
    line(12, 11, "native"),
    line(13, 1, "/opt/Ollama"),
    line(14, 13, "WebKitGPUProcess"),
    line(15, 10, "/usr/bin/python3", "python3 -m mlx_lm.server --port 9000"),
    line(16, 10, "/opt/custom-model"),
    line(17, 10, "normal"),
    line(18, 10, "/opt/llama-server-monitor"),
    line(19, 16, "native"),
  ];
  const tree = attributeProcesses(records, [10], new Set(), identity, [
    "CUSTOM-MODEL",
  ]);
  expect(tree.included.map((record) => record.pid)).toEqual([10, 17, 18]);
  expect(tree.excluded.map((record) => record.pid)).toEqual([
    11, 12, 13, 14, 15, 16, 19,
  ]);
});
