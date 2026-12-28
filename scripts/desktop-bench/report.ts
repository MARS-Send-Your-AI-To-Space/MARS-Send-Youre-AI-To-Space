import { analyze, type measures, reduction } from "./stats";
import type { App, AppIdentity, Options, RunResult } from "./types";

export interface ReportContext {
  mode: "live" | "fixture";
  host?: { macOS: string; architecture: string };
  bundles?: Record<App, AppIdentity>;
}

export function makeReport(
  runs: readonly RunResult[],
  options: Options,
  context: ReportContext,
) {
  return {
    schemaVersion: 1,
    ...context,
    protocol: {
      coldRuns: options.coldRuns,
      warmRuns: options.warmRuns,
      interleave: options.interleave,
      windowWidth: options.windowWidth,
      windowHeight: options.windowHeight,
      startupTimeoutMs: options.startupTimeoutMs,
      settleMs: options.settleMs,
      chatSettleMs: options.chatSettleMs,
      chat: options.chatHook ? "hook" : options.manualChat ? "manual" : null,
      exclusions: options.exclude,
    },
    runs,
    ...analyze(runs),
  };
}

const labels: Record<keyof typeof measures, string> = {
  cold: "Cold start (ms)",
  warm: "Warm start (ms)",
  idlePhysical: "Idle physical footprint (MiB)",
  idleRss: "Idle RSS (MiB)",
  chatPhysical: "Chat physical footprint (MiB)",
  chatRss: "Chat RSS (MiB)",
};

export function renderMarkdown(report: ReturnType<typeof makeReport>): string {
  const status = (passed: boolean | null) =>
    passed === null ? "N/A" : passed ? "PASS" : "FAIL";
  const lines = [
    "# Electron vs. Tauri desktop benchmark",
    "",
    report.mode === "fixture"
      ? "**Fixture only — not a fresh Mac measurement.**"
      : `Fresh paired run on macOS ${report.host?.macOS ?? "unknown"} (${report.host?.architecture ?? "unknown"}).`,
    "",
    "| Metric | Electron median / p95 / mean | Tauri median / p95 / mean | Tauri median reduction | Gate |",
    "|---|---:|---:|---:|---|",
  ];
  for (const measure of Object.keys(labels) as (keyof typeof labels)[]) {
    const e = report.electron[measure];
    const t = report.tauri[measure];
    const factor = measure === "cold" || measure === "warm" ? 1 : 1024 ** 2;
    const fmt = (stats: typeof e) =>
      stats
        ? [stats.median, stats.p95, stats.mean]
            .map((value) => (value / factor).toFixed(1))
            .join(" / ")
        : "—";
    const delta = reduction(e?.median, t?.median);
    const gate =
      measure in report.gate &&
      measure !== "warm" &&
      measure !== "chatPhysical" &&
      measure !== "chatRss"
        ? report.gate[measure]
        : undefined;
    lines.push(
      `| ${labels[measure]} | ${fmt(e)} | ${fmt(t)} | ${delta === null ? "—" : `${(delta * 100).toFixed(1)}%`} | ${gate ? `${status(gate.passed)} (≥${gate.threshold * 100}%)` : "—"} |`,
    );
  }
  lines.push(
    "",
    `**Overall gate: ${status(report.gate.passed)}**`,
    "",
    "Lower is better. RSS counts shared pages in each process; physical footprint is reported separately.",
    "",
  );
  return lines.join("\n");
}
