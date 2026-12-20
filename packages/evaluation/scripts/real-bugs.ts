import { statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { assertLearningHoldout } from "../src/learning-suite";
import { loadRealBugSuite, REAL_BUG_REPOSITORIES } from "../src/real-bug-suite";
import {
  formatSelectionMessage,
  type ParsedRealBugReport,
  PILOT_SIZE,
  realBugReportSchema,
  resolveRealBugProvider,
  runRealBugSuite,
  selectRealBugTasks,
  validateResumeReport,
} from "../src/real-bugs";

const help = `Usage: bun packages/evaluation/scripts/real-bugs.ts (--dry-run | --replay | --live)
  --repos DIR --out FILE
  Live: --model ID [--base-url URL --key-env NAME] (--free | --input-rate USD --output-rate USD --max-usd-per-task USD)
  Optional: --max-tokens N --timeout-ms N --context-window N --seed N
            --training-lineage FILE --lineage-sha256 SHA256
            --tasks CSV or --pilot (first ${PILOT_SIZE} ids alphabetically; default: whole suite)
            --resume FILE (prior live report; scored trials are carried over)
            Live pacing: --max-requests N (default 50, hard cap incl. retries)
            --calls-per-minute N (default 20)
  Offline: --dry-run checks parent/fix controls; --replay exercises all edit formats.
  Requires Linux, Bubblewrap, delegated cgroup v2, Git, tar and Python 3.
  Additional runtimes by task: Node.js on PATH, /usr/bin/gcc with libc headers, /usr/bin/perl.
  Local clones under --repos (no automatic fetch):
${Object.entries(REAL_BUG_REPOSITORIES)
  .map(([name, url]) => `    ${name}: ${url}`)
  .join("\n")}
`;

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "dry-run": { type: "boolean" },
      replay: { type: "boolean" },
      live: { type: "boolean" },
      repos: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      "base-url": { type: "string" },
      "key-env": { type: "string" },
      free: { type: "boolean" },
      "input-rate": { type: "string" },
      "output-rate": { type: "string" },
      "max-usd-per-task": { type: "string" },
      "max-tokens": { type: "string", default: "200000" },
      "timeout-ms": { type: "string", default: "180000" },
      "context-window": { type: "string", default: "65536" },
      seed: { type: "string", default: "42" },
      resume: { type: "string" },
      "training-lineage": { type: "string" },
      "lineage-sha256": { type: "string" },
      pilot: { type: "boolean" },
      tasks: { type: "string" },
      "max-requests": { type: "string", default: "50" },
      "calls-per-minute": { type: "string", default: "20" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  if (
    [values.live, values.replay, values["dry-run"]].filter(Boolean).length !==
      1 ||
    !values.repos ||
    !values.out
  )
    throw new Error(help);
  const suite = await loadRealBugSuite();
  const selection = selectRealBugTasks(
    suite.manifest.tasks.map(({ task_id }) => task_id),
    {
      ...(values.pilot ? { pilot: true } : {}),
      ...(values.tasks !== undefined ? { tasks: values.tasks } : {}),
    },
  );
  if (selection) {
    const chosen = new Set(selection.chosen);
    suite.manifest = {
      ...suite.manifest,
      tasks: suite.manifest.tasks.filter(({ task_id }) => chosen.has(task_id)),
    };
    console.log(formatSelectionMessage(selection));
  }
  const lineage = values["training-lineage"];
  const lineageSha = values["lineage-sha256"];
  if (lineage || lineageSha) {
    if (!lineage || !lineageSha)
      throw new Error("Supply both --training-lineage and --lineage-sha256");
    assertLearningHoldout(suite, await readFile(lineage, "utf8"), lineageSha);
  }

  // Carry scored trials over from a prior capped run so retries never
  // re-spend the request budget on already-answered cases. Unscored entries
  // (provider rejections, cap interruptions) are retried. The prior report
  // must match this run's suite revision, split, model and every live
  // setting, so stale or foreign scores can never mix into the pilot.
  type PriorReport = ParsedRealBugReport;
  let priorReport: PriorReport | undefined;
  if (values.resume && !values.live)
    throw new Error("--resume only applies to --live runs");
  if (values.resume && values.live) {
    // Strict parse preserves every field validation relies on; malformed
    // prior evidence is rejected outright, never silently dropped.
    priorReport = realBugReportSchema.parse(
      JSON.parse(await readFile(values.resume, "utf8")),
    );
    if (priorReport.mode !== "live")
      throw new Error("--resume report must come from a live run");
  }

  const live = values.live
    ? (() => {
        const provider = resolveRealBugProvider(
          {
            model: values.model ?? "",
            ...(values["base-url"] ? { baseUrl: values["base-url"] } : {}),
            ...(values["key-env"] ? { keyEnv: values["key-env"] } : {}),
          },
          process.env,
        );
        const finite = z.coerce.number().finite();
        const positive = finite.int().positive().max(Number.MAX_SAFE_INTEGER);
        const rate = finite.nonnegative();
        const seed = finite
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .parse(values.seed);
        const input = values["input-rate"];
        const output = values["output-rate"];
        const maxUsd = values["max-usd-per-task"];
        if (
          values.free
            ? input !== undefined ||
              output !== undefined ||
              maxUsd !== undefined
            : !input?.trim() || !output?.trim() || !maxUsd?.trim()
        )
          throw new Error(
            "Use --free for a no-cost endpoint, or set both rates and --max-usd-per-task",
          );
        const pricing = values.free
          ? { free: true }
          : {
              free: false,
              inputPerMTokUsd: rate.parse(input),
              outputPerMTokUsd: rate.parse(output),
            };
        const budget = {
          max_tokens: positive.parse(values["max-tokens"]),
          max_usd: values.free ? 0 : finite.positive().parse(maxUsd),
          max_duration_ms: positive.parse(values["timeout-ms"]),
          max_depth: 0,
          max_concurrency: 1,
        };
        let resumeOpts:
          | {
              resume: Record<
                string,
                NonNullable<PriorReport["tasks"][number]["trial"]>
              >;
              resumedRequests: number;
            }
          | undefined;
        if (priorReport) {
          validateResumeReport(priorReport, {
            suite_sha256: suite.sha256,
            split_id: suite.manifest.split_id,
            model: {
              ...provider,
              budget,
              context_window: positive.parse(values["context-window"]),
              seed,
              pricing,
            },
          });
          const resume: Record<
            string,
            NonNullable<PriorReport["tasks"][number]["trial"]>
          > = {};
          for (const row of priorReport.tasks)
            if (row.trial && typeof row.trial.solved === "boolean")
              resume[row.task_id] = row.trial;
          const priorRequests =
            priorReport.model?.cumulative_requests ??
            priorReport.model?.requests;
          if (priorRequests === undefined)
            throw new Error(
              "--resume report records no request count; the capped budget cannot be continued safely",
            );
          resumeOpts = { resume, resumedRequests: priorRequests };
        }
        return {
          provider,
          env: process.env,
          pricing,
          seed,
          ...resumeOpts,
          contextWindow: positive.parse(values["context-window"]),
          limits: {
            maxRequests: positive.parse(values["max-requests"]),
            callsPerMinute: finite
              .positive()
              .max(60)
              .parse(values["calls-per-minute"]),
          },
          budget,
        };
      })()
    : undefined;

  const repos = resolve(values.repos);
  const needed = new Set(
    suite.manifest.tasks.map(({ repository }) => repository),
  );
  const missing = [...needed].filter(
    (name) =>
      !statSync(resolve(repos, name), {
        throwIfNoEntry: false,
      })?.isDirectory(),
  );
  if (missing.length)
    throw new Error(
      `Missing local clones under ${repos}:\n` +
        missing
          .map((name) => `  ${name}: ${REAL_BUG_REPOSITORIES[name]}`)
          .join("\n"),
    );
  const report = await runRealBugSuite(
    suite,
    repos,
    live
      ? { kind: "live", model: live }
      : { kind: values.replay ? "replay" : "dry-run" },
  );
  await writeFile(values.out, `${JSON.stringify(report, null, 2)}\n`);
  const valid = report.tasks.filter(
    ({ oracle }) =>
      oracle.parent.status === "failed" &&
      oracle.upstream_fix.status === "passed",
  ).length;
  console.log(
    `Oracle controls: ${valid}/${report.total} red on parent and green with upstream fix`,
  );
  if (values.replay)
    console.log(
      "Scripted replay: applies the known upstream patches to exercise the harness and edit tools — never a model score.",
    );
  if (live || values.replay)
    console.log(
      `${values.replay ? "Scripted replay (simulated, no model)" : "Live model"}: ${report.solved}/${report.expected_trials} solved; ${report.scored} scored`,
    );
  if (live)
    console.log(
      `Actual provider requests this run (incl. retries): ${report.model?.requests ?? 0}; cumulative across resumed runs: ${report.model?.cumulative_requests ?? 0}; provider rejections (unscored): ${report.provider_errors ?? 0}`,
    );
  if (live || values.replay)
    console.log(
      `Coverage: ${report.scored}/${report.expected_trials} scored, ${report.unscored} unscored (infrastructure, not repair failures), ${report.unrun} unrun` +
        (report.scored !== report.expected_trials
          ? " — PARTIAL pilot coverage; solve_rate is null and these counts are not a complete benchmark result"
          : ""),
    );
  console.log(`Report: ${resolve(values.out)}`);
  if (
    !report.oracle_validated ||
    ((live || values.replay) && report.scored !== report.expected_trials)
  )
    process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
