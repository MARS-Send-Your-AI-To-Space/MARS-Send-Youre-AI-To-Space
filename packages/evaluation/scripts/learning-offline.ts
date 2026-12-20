import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createScriptedEditModel,
  SCRIPTED_PROFILES,
  scriptedModelRegistry,
} from "../src/edit-benchmark/fake-models";
import {
  LearningPlanSchema,
  runLearningBenchmark,
} from "../src/learning-benchmark";
import { renderLearningReport } from "../src/learning-report";
import {
  LEARNING_FIXTURE_SUITE,
  loadLearningSuite,
} from "../src/learning-suite";

const [outDir = "", count = "3", seed = "mars-learning-offline-v1", ...rest] =
  process.argv.slice(2);
const repeats = Number(count);
if (
  !outDir ||
  rest.length ||
  !seed ||
  !LearningPlanSchema.shape.repeats.safeParse(repeats).success
)
  throw new Error(
    "Usage: bun packages/evaluation/scripts/learning-offline.ts NEW_DIR [REPEATS=3] [SEED]",
  );

const suite = await loadLearningSuite(LEARNING_FIXTURE_SUITE, process.cwd());
const tasks = suite.tasks.map(({ task }) => task);
await mkdir(outDir, { mode: 0o700 });
async function scripted(id: string) {
  const profile = SCRIPTED_PROFILES[id];
  if (!profile) throw new Error(`Missing scripted profile: ${id}`);
  const model = await scriptedModelRegistry(join(outDir, id), `scripted/${id}`);
  return { ...model, fetch: createScriptedEditModel({ tasks, profile }).fetch };
}
const baseline = await scripted("small-model");
const specialist = await scripted("oracle");
const report = await runLearningBenchmark({
  mode: "offline",
  suite,
  outDir,
  bindings: { baseline, specialist },
  plan: {
    schema: "mars.learning-plan/v1",
    suite_sha256: suite.sha256,
    seed,
    repeats,
    budget_per_task: {
      max_tokens: 1_000_000,
      max_usd: 1,
      max_duration_ms: 30_000,
    },
    max_total_usd: tasks.length * repeats * 2,
    arms: {
      baseline: { model: baseline.modelId },
      specialist: { model: specialist.modelId, lineage_sha256: "0".repeat(64) },
    },
  },
});
const markdown = renderLearningReport(report);
await writeFile(
  join(outDir, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
  { mode: 0o600 },
);
await writeFile(join(outDir, "report.md"), markdown, { mode: 0o600 });
console.log(markdown);
