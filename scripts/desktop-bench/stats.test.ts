import { expect, test } from "bun:test";
import { analyze, summarize } from "./stats";
import type { RunResult } from "./types";

test("uses sorted median, nearest-rank p95 and arithmetic mean", () => {
  expect(summarize([5, 1, 4, 2, 8])).toEqual({
    median: 4,
    p95: 8,
    mean: 4,
    min: 1,
    max: 8,
    count: 5,
  });
  expect(summarize([3, 1])).toMatchObject({ median: 2, p95: 3 });
  expect(
    summarize(Array.from({ length: 20 }, (_, index) => index + 1))?.p95,
  ).toBe(19);
  expect(summarize([])).toBeNull();
  expect(() => summarize([Number.POSITIVE_INFINITY])).toThrow(
    "finite and nonnegative",
  );
  expect(() => summarize([-1])).toThrow("finite and nonnegative");
});

function run(
  app: RunResult["app"],
  phase: RunResult["phase"],
  startupMs: number,
  physicalBytes: number,
  rssBytes: number,
): RunResult {
  return {
    app,
    phase,
    startupMs,
    idle: { physicalBytes, rssBytes },
    chat: { physicalBytes: physicalBytes + 2, rssBytes: rssBytes + 4 },
  };
}

test("separates warm/cold startup and accepts precise thresholds inclusively", () => {
  const results = analyze([
    run("electron", "cold", 1000, 100, 150),
    run("electron", "warm", 200, 100, 150),
    run("tauri", "cold", 850, 80, 120),
    run("tauri", "warm", 1000, 80, 120),
  ]);
  expect(results.electron.cold?.median).toBe(1000);
  expect(results.tauri.warm?.median).toBe(1000);
  expect(results.tauri.chatRss).toMatchObject({ median: 124, count: 2 });
  expect(results.gate).toEqual({
    cold: { threshold: 0.15, improvement: 0.15, passed: true },
    idlePhysical: { threshold: 0.2, improvement: 0.2, passed: true },
    idleRss: { threshold: 0.2, improvement: 0.2, passed: true },
    passed: true,
  });
});

test("each gate can fail independently and missing or zero baselines are not passes", () => {
  const electron = run("electron", "cold", 1000, 100, 100);
  for (const [tauri, failure] of [
    [run("tauri", "cold", 851, 80, 80), "cold"],
    [run("tauri", "cold", 850, 81, 80), "idlePhysical"],
    [run("tauri", "cold", 850, 80, 81), "idleRss"],
  ] as const) {
    const { gate } = analyze([electron, tauri]);
    expect(gate[failure].passed).toBe(false);
    expect(gate.passed).toBe(false);
  }
  expect(analyze([electron]).gate.passed).toBeNull();
  expect(analyze([]).gate.passed).toBeNull();
  const zero = analyze([
    run("electron", "cold", 0, 0, 0),
    run("tauri", "cold", 1, 1, 1),
  ]);
  expect(zero.gate.cold.improvement).toBeNull();
  expect(zero.gate.passed).toBeNull();
});
