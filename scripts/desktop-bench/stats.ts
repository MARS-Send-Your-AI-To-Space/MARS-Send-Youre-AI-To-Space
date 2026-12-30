import type { App, RunResult } from "./types";

export function summarize(samples: readonly number[]) {
  if (!samples.length) return null;
  if (samples.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error("Benchmark samples must be finite and nonnegative");
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return {
    median: sorted.length % 2 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0,
    mean: sorted.reduce((sum, sample) => sum + sample, 0) / sorted.length,
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    count: sorted.length,
  };
}

export const measures = {
  cold: (run: RunResult) =>
    run.phase === "cold" && run.cacheDropSucceeded !== false
      ? run.startupMs
      : undefined,
  warm: (run: RunResult) => (run.phase === "warm" ? run.startupMs : undefined),
  idlePhysical: (run: RunResult) => run.idle.physicalBytes,
  idleRss: (run: RunResult) => run.idle.rssBytes,
  idlePss: (run: RunResult) => run.idle.pssBytes,
  chatPhysical: (run: RunResult) => run.chat.physicalBytes,
  chatRss: (run: RunResult) => run.chat.rssBytes,
  chatPss: (run: RunResult) => run.chat.pssBytes,
};

type Measure = keyof typeof measures;
type Summary = ReturnType<typeof summarize>;

function appStats(
  runs: readonly RunResult[],
  app: App,
): Record<Measure, Summary> {
  const each = runs.filter((run) => run.app === app);
  const metric = (measure: Measure) =>
    summarize(each.flatMap((run) => measures[measure](run) ?? []));
  return {
    cold: metric("cold"),
    warm: metric("warm"),
    idlePhysical: metric("idlePhysical"),
    idleRss: metric("idleRss"),
    idlePss: metric("idlePss"),
    chatPhysical: metric("chatPhysical"),
    chatRss: metric("chatRss"),
    chatPss: metric("chatPss"),
  };
}

export function reduction(
  electron: number | undefined,
  tauri: number | undefined,
): number | null {
  return electron !== undefined && electron > 0 && tauri !== undefined
    ? (electron - tauri) / electron
    : null;
}

function criterion(electron: Summary, tauri: Summary, threshold: number) {
  const improvement = reduction(electron?.median, tauri?.median);
  return {
    threshold,
    improvement,
    passed: improvement === null ? null : improvement >= threshold,
  };
}

export function analyze(runs: readonly RunResult[]) {
  const electron = appStats(runs, "electron");
  const tauri = appStats(runs, "tauri");
  const incomplete = runs.some(
    (run) => run.phase === "cold" && run.cacheDropSucceeded === false,
  );
  const cold = incomplete
    ? criterion(null, null, 0.15)
    : criterion(electron.cold, tauri.cold, 0.15);
  const idlePhysical = criterion(
    electron.idlePhysical,
    tauri.idlePhysical,
    0.2,
  );
  const idleRss = criterion(electron.idleRss, tauri.idleRss, 0.2);
  const criteria = [cold.passed, idlePhysical.passed, idleRss.passed];
  const passed = criteria.includes(false)
    ? false
    : criteria.includes(null)
      ? null
      : true;
  return { electron, tauri, gate: { cold, idlePhysical, idleRss, passed } };
}
