import { expect, test } from "bun:test";
import {
  aggregateMemory,
  parseBytes,
  parseFootprint,
  parseTop,
  parseVmmap,
} from "./memory";
import type { AttributedProcess } from "./types";

test("parses byte, K/M/G decimal/binary suffixes and top delta markers", () => {
  for (const [value, bytes] of [
    ["123 B", 123],
    ["42", 42],
    ["1,024 B", 1024],
    ["4K", 4096],
    ["2KB", 2048],
    ["12 KiB", 12 * 1024],
    ["2MB-", 2 * 1024 ** 2],
    ["3MiB+", 3 * 1024 ** 2],
    ["2.5G", 2.5 * 1024 ** 3],
    ["1.5 GB", 1.5 * 1024 ** 3],
    ["1 GiB", 1024 ** 3],
  ] as const) {
    expect(parseBytes(value)).toBe(bytes);
  }
  for (const malformed of ["N/A", "", "-5M", "1.2.3M", "3 XB"])
    expect(parseBytes(malformed)).toBeUndefined();
});

test("parses current footprint from each macOS tool and never substitutes peak or RSS", () => {
  expect(
    parseFootprint(
      "Auxiliary data:\n phys_footprint: 70 MB\n phys_footprint_peak: 99 MB",
    ),
  ).toBe(70 * 1024 ** 2);
  expect(parseFootprint("Physical footprint: 1.25 GiB")).toBe(1.25 * 1024 ** 3);
  expect(parseFootprint("phys_footprint_peak: 99 MB")).toBeUndefined();
  expect(
    parseVmmap(
      "Physical footprint:         56.4M\nPhysical footprint (peak): 92M",
    ),
  ).toBe(Math.round(56.4 * 1024 ** 2));
  expect(parseVmmap("RSS: 4M\nPhysical footprint (peak): 92M")).toBeUndefined();
  expect([
    ...parseTop("Processes: 2 total\nPID MEM\n431 60M+\n100 4200K-\n90 N/A"),
  ]).toEqual([
    [431, 60 * 1024 ** 2],
    [100, 4200 * 1024],
  ]);
  expect([...parseTop("Processes: 0 total\n431 60M")]).toEqual([]);
  expect([...parseTop("PID MEM\n431 10M\nPID MEM\n431 14M")]).toEqual([
    [431, 14 * 1024 ** 2],
  ]);
});

test("aggregates pids, categories and ps RSS KiB independently; missing footprint fails", () => {
  const root: AttributedProcess = {
    pid: 1,
    ppid: 0,
    rssKiB: 2048,
    command: "MARS",
    args: "",
    category: "main",
    attribution: "root",
  };
  const helper: AttributedProcess = {
    ...root,
    pid: 2,
    command: "WebKitGPUProcess",
    category: "webkit",
    attribution: "launch-delta",
    rssKiB: 1024,
  };
  const excluded = [
    { pid: 3, ppid: 1, rssKiB: 999999, command: "ollama", args: "" },
  ];
  const samples = new Map([
    [1, { physicalBytes: 140, source: "top" } as const],
    [2, { physicalBytes: 45, source: "vmmap" } as const],
  ]);
  expect(aggregateMemory([root, helper], excluded, samples)).toMatchObject({
    physicalBytes: 185,
    rssBytes: 3072 * 1024,
    excluded,
    categories: {
      main: { physicalBytes: 140, rssBytes: 2048 * 1024 },
      webkit: { physicalBytes: 45, rssBytes: 1024 ** 2 },
      workbench: { physicalBytes: 0, rssBytes: 0 },
      child: { physicalBytes: 0, rssBytes: 0 },
    },
    processes: [
      { pid: 1, source: "top" },
      { pid: 2, source: "vmmap" },
    ],
  });
  expect(aggregateMemory([], [], new Map())).toMatchObject({
    physicalBytes: 0,
    rssBytes: 0,
    processes: [],
  });
  expect(() => aggregateMemory([helper], [], new Map())).toThrow(
    "No physical footprint for PID 2",
  );
});
