import { analyze, type measures, reduction } from "./stats";
import type { App, AppIdentity, Options, RunResult } from "./types";

export interface ReportContext {
  mode: "live" | "fixture";
  host?: { macOS?: string; linux?: string; architecture: string };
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
  idlePss: "Idle PSS (MiB)",
  chatPhysical: "Chat physical footprint (MiB)",
  chatRss: "Chat RSS (MiB)",
  chatPss: "Chat PSS (MiB)",
};

export function renderMarkdown(report: ReturnType<typeof makeReport>): string {
  const status = (passed: boolean | null) =>
    passed === null ? "N/A" : passed ? "PASS" : "FAIL";
  const linux = report.host?.linux;
  const physical = linux ? "private" : "physical";
  const host = linux
    ? `Linux ${linux}`
    : `macOS ${report.host?.macOS ?? "unknown"}`;
  const lines = [
    "# Electron vs. Tauri desktop benchmark",
    "",
    report.mode === "fixture"
      ? "**Fixture only — not a fresh Mac measurement.**"
      : `Fresh paired run on ${host} (${report.host?.architecture ?? "unknown"}).`,
    "",
    ...(report.runs.some((run) => run.cacheDropSucceeded === false)
      ? [
          "**Cache drop failed for one or more cold-designated launches. Those launches were restarts, not cache-cold measurements.**",
          "",
        ]
      : []),
    "| Metric | Electron median / p95 / mean | Tauri median / p95 / mean | Tauri median reduction | Gate |",
    "|---|---:|---:|---:|---|",
  ];
  for (const measure of Object.keys(labels) as (keyof typeof labels)[]) {
    const e = report.electron[measure];
    const t = report.tauri[measure];
    if (!linux && (measure === "idlePss" || measure === "chatPss") && !e && !t)
      continue;
    const factor = measure === "cold" || measure === "warm" ? 1 : 1024 ** 2;
    const fmt = (stats: typeof e) =>
      stats
        ? [stats.median, stats.p95, stats.mean]
            .map((value) => (value / factor).toFixed(1))
            .join(" / ")
        : "—";
    const delta = reduction(e?.median, t?.median);
    const gate =
      measure === "cold" || measure === "idlePhysical" || measure === "idleRss"
        ? report.gate[measure]
        : undefined;
    const label = linux
      ? labels[measure].replace("physical footprint", "private footprint")
      : labels[measure];
    lines.push(
      `| ${label} | ${fmt(e)} | ${fmt(t)} | ${delta === null ? "—" : `${(delta * 100).toFixed(1)}%`} | ${gate ? `${status(gate.passed)} (≥${gate.threshold * 100}%)` : "—"} |`,
    );
  }
  lines.push(
    "",
    `**Overall gate: ${status(report.gate.passed)}**`,
    "",
    linux
      ? "Lower is better. RSS counts shared pages in each process; PSS apportions shared pages. Private footprint sums private clean and dirty pages, or uses anonymous RSS where the process only exposes status. Whole-tree PSS is unavailable if any process lacks it."
      : "Lower is better. RSS counts shared pages in each process; physical footprint is reported separately.",
    "",
    "## Individual launches",
    "",
    `| Run | App | Phase | Startup (ms) | Idle ${physical} footprint (MiB) | Idle PSS (MiB) | Idle RSS (MiB) | Chat ${physical} footprint (MiB) | Chat PSS (MiB) | Chat RSS (MiB) |${linux ? " Cache drop |" : ""}`,
    `|---:|---|---|---:|---:|---:|---:|---:|---:|---:|${linux ? "---|" : ""}`,
  );
  const mib = (bytes: number | undefined) =>
    bytes === undefined ? "—" : (bytes / 1024 ** 2).toFixed(1);
  for (const [index, run] of report.runs.entries()) {
    const drop =
      run.cacheDropSucceeded === undefined
        ? "—"
        : run.cacheDropSucceeded
          ? "Dropped"
          : "Not dropped";
    lines.push(
      `| ${index + 1} | ${run.app} | ${run.phase} | ${run.startupMs.toFixed(1)} | ${mib(run.idle.physicalBytes)} | ${mib(run.idle.pssBytes)} | ${mib(run.idle.rssBytes)} | ${mib(run.chat.physicalBytes)} | ${mib(run.chat.pssBytes)} | ${mib(run.chat.rssBytes)} |${linux ? ` ${drop} |` : ""}`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
