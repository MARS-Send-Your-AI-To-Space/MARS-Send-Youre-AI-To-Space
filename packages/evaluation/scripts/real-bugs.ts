import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { assertLearningHoldout } from "../src/learning-suite";
import { loadRealBugSuite } from "../src/real-bug-suite";
import { resolveRealBugProvider, runRealBugSuite } from "../src/real-bugs";

const help = `Usage: bun packages/evaluation/scripts/real-bugs.ts (--dry-run | --replay | --live)
  --repos DIR --out FILE
  Live: --model ID [--base-url URL --key-env NAME] (--free | --input-rate USD --output-rate USD --max-usd-per-task USD)
  Optional: --max-tokens N --timeout-ms N --context-window N --seed N
            --training-lineage FILE --lineage-sha256 SHA256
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
      "training-lineage": { type: "string" },
      "lineage-sha256": { type: "string" },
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
  const lineage = values["training-lineage"];
  const lineageSha = values["lineage-sha256"];
  if (lineage || lineageSha) {
    if (!lineage || !lineageSha)
      throw new Error("Supply both --training-lineage and --lineage-sha256");
    assertLearningHoldout(suite, await readFile(lineage, "utf8"), lineageSha);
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
        return {
          provider,
          env: process.env,
          pricing,
          seed,
          contextWindow: positive.parse(values["context-window"]),
          budget: {
            max_tokens: positive.parse(values["max-tokens"]),
            max_usd: values.free ? 0 : finite.positive().parse(maxUsd),
            max_duration_ms: positive.parse(values["timeout-ms"]),
            max_depth: 0,
            max_concurrency: 1,
          },
        };
      })()
    : undefined;

  const report = await runRealBugSuite(
    suite,
    resolve(values.repos),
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
  if (live || values.replay)
    console.log(
      `${values.replay ? "Scripted replay (not live)" : "Live"}: ${report.solved}/${report.expected_trials} solved; ${report.scored} scored`,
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
