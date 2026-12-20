import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { Budget, ModelConfig } from "@mars/contracts";
import { sha256 } from "@mars/contracts/canonical";
import {
  MARS_EDIT_FORMATS,
  type MarsEditFormat,
  openRuntimeSession,
  type RuntimeFailureCode,
} from "@mars/execution";
import { loadModelRegistry } from "@mars/providers";
import { searchWorkspaceTree } from "@mars/workspaces";
import { z } from "zod";
import { MARS_EDIT_FORMAT_DRIVERS } from "./edit-benchmark/arms";
import {
  createRealBugReplay,
  replaySettings,
  type SourceChange,
} from "./real-bug-replay";
import {
  type BugRuntime,
  prepareBugRuntime,
  runBugSandbox,
  verifyRealBug,
} from "./real-bug-sandbox";
import {
  applyRealBugFix,
  checkoutFor,
  projectRealBug,
  type RealBugSuite,
  type RealBugTask,
} from "./real-bug-suite";

type Env = Record<string, string | undefined>;

export function resolveRealBugProvider(
  options: { model: string; baseUrl?: string; keyEnv?: string },
  env: Env,
) {
  if (!options.model.trim()) throw new Error("--model is required");
  if (options.baseUrl && !options.keyEnv)
    throw new Error("--base-url requires --key-env");
  const keyEnv = options.keyEnv ?? "OPENROUTER_API_KEY";
  if (!/^[A-Z][A-Z0-9_]*$/.test(keyEnv)) throw new Error("Invalid --key-env");
  const url = new URL(options.baseUrl ?? "https://openrouter.ai/api/v1");
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error("Use a credential-free HTTPS base URL (or loopback HTTP)");
  if (!env[keyEnv]?.trim()) throw new Error(`${keyEnv} is not set`);
  return { model: options.model, baseUrl: url.href.replace(/\/$/, ""), keyEnv };
}

type Provider = ReturnType<typeof resolveRealBugProvider>;

export interface Observation {
  changed: boolean;
  toolErrors: string[];
  editCalls: number;
  content: string;
  failureCode?: RuntimeFailureCode;
  paused?: boolean;
}

export function classifyRealBugFailure(
  verifier: "passed" | "failed" | "error",
  observed: Observation,
) {
  if (verifier === "passed") return null;
  if (verifier === "error") return "verification";
  if (observed.failureCode === "budget_exhausted" || observed.paused)
    return "context";
  if (observed.changed || observed.editCalls > 0) return "edits";
  if (
    observed.toolErrors.length ||
    observed.failureCode ||
    /<function=[A-Za-z0-9_]+>|<\/?tool_call>/.test(observed.content)
  )
    return "tool_use";
  return "context";
}

const toolErrorSchema = z.object({
  type: z.literal("message"),
  message: z.object({
    role: z.literal("toolResult"),
    isError: z.literal(true),
    toolName: z.string(),
  }),
});
const editNames = new Set([
  "mars_edit",
  "mars_replace",
  "mars_apply_patch",
  "mars_write",
  "mars_delete",
]);

type ModelSettings = {
  provider: Provider;
  env: Env;
  budget: Budget;
  contextWindow: number;
  seed: number;
  pricing: ModelConfig["pricing"];
  editFormat?: MarsEditFormat;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  limits?: LiveLimits;
  // Prior scored trials by task id (from --resume): reused verbatim so a
  // capped pilot never spends budget re-answering a finished case. Shape is
  // the strictly validated passthrough evidence from the prior report.
  resume?: Record<
    string,
    NonNullable<ParsedRealBugReport["tasks"][number]["trial"]>
  >;
  // Requests the prior run already consumed against the same capped budget;
  // the meter starts here so resume never resets into a fresh budget.
  resumedRequests?: number;
};

// Strict shape of a prior report accepted for --resume. Every field later
// validation relies on is preserved — nothing is stripped before checking —
// and malformed trial evidence is rejected outright.
const resumedTrialSchema = z
  .object({
    solved: z.boolean().nullable(),
    category: z
      .enum(["tool_use", "edits", "context", "verification"])
      .nullable(),
    changed: z.boolean(),
    elapsed_ms: z.number(),
    verifier: z
      .object({ status: z.enum(["passed", "failed", "error"]) })
      // Keep the complete grading evidence (exit_code, stdout, stderr):
      // validation keys on status; nothing else is stripped.
      .passthrough(),
  })
  // Keep the rest of the evidence (agent detail, request counts) intact:
  // validation checks the fields scoring relies on; nothing else is stripped.
  .passthrough();
const budgetSchema = z.object({
  max_tokens: z.number(),
  max_usd: z.number(),
  max_duration_ms: z.number(),
  max_depth: z.number(),
  max_concurrency: z.number(),
});
const pricingSchema = z.object({
  free: z.boolean(),
  inputPerMTokUsd: z.number().optional(),
  outputPerMTokUsd: z.number().optional(),
});
export const realBugReportSchema = z.object({
  schema: z.literal("mars.real-bug-report/v1"),
  mode: z.enum(["dry-run", "live", "replay"]),
  suite_sha256: z.string(),
  split_id: z.string(),
  model: z
    .object({
      model: z.string(),
      baseUrl: z.string(),
      seed: z.number(),
      context_window: z.number(),
      budget: budgetSchema,
      pricing: pricingSchema,
      cumulative_requests: z.number().optional(),
      // Older live reports predate cumulative counting but still recorded
      // per-run requests; either anchors the resumed meter.
      requests: z.number().optional(),
    })
    .nullable(),
  tasks: z.array(
    z.object({
      task_id: z.string(),
      trial: resumedTrialSchema.nullable().optional(),
    }),
  ),
});
export type ParsedRealBugReport = z.infer<typeof realBugReportSchema>;

// What a prior live report must agree with before its scores can be resumed:
// the suite revision and split, and every live setting that could change what
// a score means. Anything else would mix stale or foreign scores into a pilot.
export function validateResumeReport(
  prior: {
    suite_sha256: string;
    split_id: string;
    model: {
      model: string;
      baseUrl: string;
      seed: number;
      context_window: number;
      budget: Budget;
      pricing: ModelConfig["pricing"];
    } | null;
  },
  current: {
    suite_sha256: string;
    split_id: string;
    model: {
      model: string;
      baseUrl: string;
      seed: number;
      context_window: number;
      budget: Budget;
      pricing: ModelConfig["pricing"];
    };
  },
) {
  if (!prior.model) throw new Error("Resume report is not a live run");
  const fields: [string, unknown, unknown][] = [
    ["suite_sha256", prior.suite_sha256, current.suite_sha256],
    ["split_id", prior.split_id, current.split_id],
    ["model.model", prior.model.model, current.model.model],
    ["model.baseUrl", prior.model.baseUrl, current.model.baseUrl],
    ["model.seed", prior.model.seed, current.model.seed],
    [
      "model.context_window",
      prior.model.context_window,
      current.model.context_window,
    ],
  ];
  for (const key of [
    "max_tokens",
    "max_usd",
    "max_duration_ms",
    "max_depth",
    "max_concurrency",
  ] as const)
    fields.push([
      `budget.${key}`,
      prior.model.budget[key],
      current.model.budget[key],
    ]);
  for (const key of ["free", "inputPerMTokUsd", "outputPerMTokUsd"] as const)
    fields.push([
      `pricing.${key}`,
      prior.model.pricing[key],
      current.model.pricing[key],
    ]);
  for (const [name, before, after] of fields)
    if (before !== after)
      throw new Error(
        `Resume mismatch on ${name}: report has ${String(before)}, run wants ${String(after)}`,
      );
}

export type LiveLimits = { maxRequests: number; callsPerMinute: number };

// Paces live provider calls and hard-caps total requests including retries,
// so a run can never exceed its quota. Throws once the cap is reached.
export function meteredFetch(
  limits: LiveLimits,
  inner?: (input: string, init?: RequestInit) => Promise<Response>,
  // Requests already consumed by prior runs of the same capped budget, so a
  // resumed pilot never resets into an accidental fresh budget.
  initialCount = 0,
) {
  const base = inner ?? globalThis.fetch;
  let count = initialCount;
  let exhausted = false;
  let rejections = 0;
  let nextAt = 0;
  const intervalMs = Math.ceil(60_000 / limits.callsPerMinute);
  const fetch = async (input: string, init?: RequestInit) => {
    // Upstream 429s are transient shared-pool overload, not trial outcomes:
    // retry once, honoring Retry-After; every attempt counts against the
    // same cap and pacing as a fresh request. One retry keeps a recoverable
    // blip from wasting a trial without burning scarce capped budget on a
    // saturated pool.
    for (let attempt = 0; ; attempt++) {
      if (count >= limits.maxRequests) {
        exhausted = true;
        throw new Error(`Live request cap reached (${limits.maxRequests})`);
      }
      const wait = nextAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      count++;
      nextAt = Date.now() + intervalMs;
      // Refuse redirects: a followed redirect is an uncounted, unpaced request.
      let response: Response;
      try {
        response = await base(input, { ...init, redirect: "manual" });
      } catch (cause) {
        // Transport failure before any HTTP response: nothing reached the
        // provider at all.
        rejections++;
        throw cause;
      }
      if (response.status !== 429 || attempt >= 1) {
        // Only an unrecovered failure counts as a rejection: a 429 a retry
        // recovered from still delivered a model reply. A 200 whose stream
        // fails validation is a scored model failure, not a rejection.
        if (response.status >= 400) rejections++;
        return response;
      }
      // Honor the provider's cooldown exactly: Retry-After may be integer
      // seconds or an HTTP-date, and is never truncated short. A cooldown
      // long enough to outlive the trial timeout ends retrying instead of
      // spending the budget on an expired request — an unrecovered
      // rejection like any final HTTP error, so the trial stays unscored.
      const delaySeconds = retryAfterSeconds(
        response.headers.get("retry-after"),
      );
      if (delaySeconds > 30) {
        rejections++;
        return response;
      }
      await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
    }
  };
  return {
    fetch,
    count: () => count,
    exhausted: () => exhausted,
    rejections: () => rejections,
  };
}

// Retry-After as seconds-to-wait: integer seconds or an HTTP-date. A missing
// or unparsable header falls back to 5s — never zero from coercing null.
export function retryAfterSeconds(header: string | null) {
  if (!header) return 5;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(header);
  if (!Number.isNaN(at)) return Math.max(0, (at - Date.now()) / 1000);
  return 5;
}

// A trial stopped by infrastructure (the live request cap, or a provider
// rejection before any answer was generated) keeps its agent/verifier
// evidence but contributes neither a score nor a failure category, so
// failure totals reflect scored repairs only.
export function unscoredTrial<T extends { solved: boolean | null }>(
  trial: T & { category: string | null },
) {
  return trial.solved === true
    ? trial
    : { ...trial, solved: null, category: null };
}

// The pilot preselects the first 12 task ids in lexicographic order, fixed
// before scoring and independent of any result.
export const PILOT_SIZE = 12;

// Resolves --pilot / --tasks into a concrete, deduplicated selection and the
// omitted ids — computed before filtering, so they are always reported.
export function selectRealBugTasks(
  allIds: string[],
  options: { pilot?: boolean; tasks?: string },
) {
  if (options.pilot && options.tasks !== undefined)
    throw new Error("Use either --pilot or --tasks, not both");
  const requested = options.pilot
    ? [...allIds].sort().slice(0, PILOT_SIZE)
    : options.tasks !== undefined
      ? options.tasks
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      : undefined;
  if (!requested) return undefined;
  if (!requested.length) throw new Error("--tasks must list at least one id");
  const known = new Set(allIds);
  for (const id of requested)
    if (!known.has(id)) throw new Error(`Unknown task: ${id}`);
  const chosen = [...new Set(requested)].sort();
  const omitted = allIds.filter((id) => !chosen.includes(id));
  return { chosen, omitted };
}

export function formatSelectionMessage(selection: {
  chosen: string[];
  omitted: string[];
}) {
  return (
    `Preselected tasks: ${selection.chosen.join(", ")}` +
    (selection.omitted.length
      ? ` (omitted: ${selection.omitted.join(", ")})`
      : "")
  );
}

// True when the provider never delivered anything usable: a rejection
// (HTTP error, transport failure, or an in-stream error before output)
// leaves no answer, no tool activity and no validated tokens. Any streamed
// evidence means the model reply itself failed validation — a scored model
// failure, not a rejection.
export function isProviderRejection(trial: {
  solved: boolean | null;
  agent: {
    failureCode?: string | undefined;
    usage?: { output_tokens?: number } | null | undefined;
    editCalls?: number;
    toolErrors?: string[];
    toolCalls?: Record<string, number>;
  } | null;
}) {
  const agent = trial.agent;
  return (
    trial.solved !== true &&
    agent?.failureCode === "provider_error" &&
    !(agent.usage?.output_tokens ?? 0) &&
    !(agent.editCalls ?? 0) &&
    !agent.toolErrors?.length &&
    !Object.keys(agent.toolCalls ?? {}).length
  );
}

async function trialRegistry(state: string, settings: ModelSettings) {
  const { provider, env, contextWindow, pricing } = settings;
  const modelsDir = join(state, ".mars");
  await mkdir(modelsDir, { recursive: true });
  await writeFile(
    join(modelsDir, "models.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "real-bug",
          kind: "openai-compatible",
          baseUrl: provider.baseUrl,
          apiKeyEnv: provider.keyEnv,
        },
      ],
      models: [
        {
          id: "real-bug/model",
          providerId: "real-bug",
          model: provider.model,
          capabilities: { tools: true, vision: false, contextWindow },
          pricing,
        },
      ],
      routes: { default: ["real-bug/model"] },
      policy: { allowPaid: !pricing.free },
    }),
  );
  return loadModelRegistry({ cwd: state, home: state, env });
}

const reproductionHints = {
  python: "Python package (python3 -B)",
  javascript: "JavaScript module (node --jitless, CommonJS)",
  c: "C library (gcc -std=c99 cJSON.c /tmp/test.c -I. -lm -o /tmp/test)",
  perl: "Perl module (perl -Ilib -MYAML::Tiny)",
} satisfies Record<RealBugTask["language"], string>;

export async function runRealBugAgent(
  input: ModelSettings & {
    task: RealBugTask;
    node?: string | null;
    workspace: string;
    state: string;
    files: string[];
  },
) {
  const { workspace, files, state, task, budget, provider } = input;
  const env = { [provider.keyEnv]: input.env[provider.keyEnv] };
  const registry = await trialRegistry(state, { ...input, env });
  const allowed = new Set(files);
  const sourcePath = (path: string) => {
    const name = isAbsolute(path)
      ? relative(workspace, path)
      : path.replace(/^\.\//, "");
    if (!allowed.has(name))
      throw new Error("File is not in the task source projection");
    return join(workspace, name);
  };
  const format = input.editFormat;
  const controller = new AbortController();
  const toolCalls: Record<string, number> = {};
  let executionFailures = 0;
  const instruction = [
    task.request,
    `Edit the projected ${reproductionHints[task.language]} in this workspace. Use mars_grep to find source and mars_execute to run your own reproduction if useful. Commands run offline in a read-only view of your latest source with a fresh writable /tmp per command; use edit tools for changes. An independent behavioral test grades the resulting source.`,
  ].join("\n\n");
  const session = await openRuntimeSession({
    task: {
      schema_version: 1,
      task_id: randomUUID(),
      session_id: randomUUID(),
      scope: { owner_id: "real-bug-eval", project_id: "real-bug-eval" },
      revision: 0,
      request: instruction,
      acceptance_criteria: [
        "The reported bug passes an independent behavioral regression test",
      ],
      budget,
      status: "pending",
      specialist_revision: null,
      artifacts: [],
    },
    cwd: workspace,
    stateDir: state,
    registry,
    modelId: "real-bug/model",
    approvals: { read: true, write: true, execute: true },
    env,
    seed: input.seed,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(format
      ? MARS_EDIT_FORMAT_DRIVERS[format].bind({
          async read(path) {
            return readFile(sourcePath(path), "utf8");
          },
          async write(path, text) {
            await writeFile(sourcePath(path), text);
          },
          async remove() {
            throw new Error("Source projection does not allow deletion");
          },
          async exists(path) {
            sourcePath(path);
            return "file";
          },
        })
      : {}),
    tools: {
      grep: (request) => searchWorkspaceTree(workspace, request),
      read: (path) => readFile(sourcePath(path)),
      async write(path, bytes) {
        await writeFile(sourcePath(path), bytes);
      },
      async execute(argv) {
        // The model bridge restores workspace placeholders to host paths,
        // but the sandbox mounts the workspace only at /workspace.
        const remapped = argv.map((arg) =>
          arg.split(workspace).join("/workspace"),
        );
        const result = await runBugSandbox(workspace, remapped, {
          language: task.language,
          node: input.node ?? null,
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15_000),
          ]),
        });
        if (result.exit_code !== 0) executionFailures++;
        return result;
      },
      async stop() {
        controller.abort();
      },
    },
    async onEvent(event) {
      if (event.type === "tool_execution_start" && event.tool_name)
        toolCalls[event.tool_name] = (toolCalls[event.tool_name] ?? 0) + 1;
    },
  });
  try {
    const result = await session.run(instruction);
    const toolErrors = session.journalSnapshot().entries.flatMap((entry) => {
      const parsed = toolErrorSchema.safeParse(entry);
      return parsed.success ? [parsed.data.message.toolName] : [];
    });
    const editCalls = Object.entries(toolCalls).reduce(
      (total, [name, count]) => total + (editNames.has(name) ? count : 0),
      0,
    );
    return {
      status: result.status,
      content: result.content,
      failureCode: result.failure_code,
      usage: result.usage,
      toolCalls,
      toolErrors,
      editCalls,
      executionFailures,
      editFormat: session.editFormat.format,
    };
  } finally {
    await session.dispose();
  }
}

type Verification = Awaited<ReturnType<typeof verifyRealBug>>;
type Row = {
  task_id: string;
  repository: RealBugTask["repository"];
  language: RealBugTask["language"];
  parent: string;
  fix: string;
  oracle: { parent: Verification; upstream_fix: Verification };
  trial?: {
    solved: boolean | null;
    category: ReturnType<typeof classifyRealBugFailure>;
    changed: boolean;
    agent: Omit<Awaited<ReturnType<typeof runRealBugAgent>>, "content"> | null;
    verifier: Verification;
    elapsed_ms: number;
    // Live only: provider HTTP requests this trial consumed, retries included.
    requests?: number;
    // Live only: true when carried over from a prior report via --resume.
    resumed?: boolean;
  };
  replay?: {
    explicit_root: boolean;
    format: MarsEditFormat;
    stages: ReturnType<typeof createRealBugReplay>["evidence"];
    trial: NonNullable<Row["trial"]>;
  }[];
};

export async function runRealBugSuite(
  suite: RealBugSuite,
  repositories: string,
  mode:
    | { kind: "dry-run" }
    | { kind: "live"; model: ModelSettings }
    | { kind: "replay" },
) {
  const metered =
    mode.kind === "live"
      ? meteredFetch(
          mode.model.limits ?? { maxRequests: 50, callsPerMinute: 20 },
          mode.model.fetch,
          mode.model.resumedRequests ?? 0,
        )
      : undefined;
  const root = await mkdtemp(join(tmpdir(), "mars-real-bug-eval-"));
  const rows: Row[] = [];
  const prepared: {
    workspace: string;
    files: string[];
    task: RealBugTask;
    row: Row;
    changes: SourceChange[];
  }[] = [];
  try {
    const runtime = await prepareBugRuntime(root, suite);
    for (const task of suite.manifest.tasks) {
      const checkout = checkoutFor(repositories, task);
      const workspace = join(root, task.task_id);
      const gold = join(root, `gold-${task.task_id}`);
      const files = await projectRealBug(task, checkout, workspace);
      const parent = await verifyRealBug(workspace, runtime, task);
      await projectRealBug(task, checkout, gold);
      await applyRealBugFix(task, checkout, gold, files);
      const upstream_fix = await verifyRealBug(gold, runtime, task);
      const changes =
        mode.kind === "replay"
          ? (
              await Promise.all(
                files.map(async (path) => ({
                  path,
                  before: await readFile(join(workspace, path), "utf8"),
                  after: await readFile(join(gold, path), "utf8"),
                })),
              )
            ).filter(({ before, after }) => before !== after)
          : [];
      await rm(gold, { recursive: true, force: true });
      const row = {
        task_id: task.task_id,
        repository: task.repository,
        language: task.language,
        parent: task.parent,
        fix: task.fix,
        oracle: { parent, upstream_fix },
      };
      rows.push(row);
      prepared.push({ workspace, files, task, row, changes });
    }
    const oraclesValidated = rows.every(
      ({ oracle }) =>
        oracle.parent.status === "failed" &&
        oracle.upstream_fix.status === "passed",
    );
    let providerErrors = 0;
    if (mode.kind === "live" && oraclesValidated) {
      // Carry scored trials over before any live work so an early stop (cap
      // or provider rejection) can never lose a prior score.
      for (const item of prepared) {
        const prior = mode.model.resume?.[item.task.task_id];
        if (prior && typeof prior.solved === "boolean")
          item.row.trial = {
            ...(prior as unknown as NonNullable<Row["trial"]>),
            resumed: true,
          };
      }
      for (const item of prepared) {
        if (item.row.trial) continue;
        if (metered?.exhausted()) break;
        const rejectionsBefore = metered?.rejections() ?? 0;
        const requestsBefore = metered?.count() ?? 0;
        item.row.trial = await gradeTrial(
          item,
          runtime,
          join(root, `state-${item.task.task_id}`),
          { ...mode.model, ...(metered ? { fetch: metered.fetch } : {}) },
        );
        item.row.trial = {
          ...item.row.trial,
          requests: (metered?.count() ?? 0) - requestsBefore,
        };
        // A rejection is infrastructural only when the trial actually hit an
        // unrecovered HTTP/transport failure; malformed model replies arrive
        // as HTTP 200 and stay scored.
        const unrecovered = (metered?.rejections() ?? 0) > rejectionsBefore;
        if (
          item.row.trial &&
          unrecovered &&
          isProviderRejection(item.row.trial)
        ) {
          providerErrors++;
          item.row.trial = unscoredTrial(item.row.trial);
          // The provider is rejecting requests outright; stop rather than
          // burn the remaining request budget on more rejections.
          break;
        }
        // A trial cut off by the request cap is infrastructural, not a
        // failed repair: leave it unscored and stop.
        if (metered?.exhausted() && item.row.trial)
          item.row.trial = unscoredTrial(item.row.trial);
      }
    }
    if (mode.kind === "replay" && oraclesValidated) {
      for (const [index, item] of prepared.entries()) {
        const explicit_root = index % 2 === 0;
        item.row.replay = [];
        for (const format of MARS_EDIT_FORMATS) {
          const workspace = join(root, `replay-${item.task.task_id}-${format}`);
          for (const path of item.files) {
            const target = join(workspace, path);
            await mkdir(dirname(target), { recursive: true });
            await copyFile(join(item.workspace, path), target);
          }
          const replay = createRealBugReplay(
            format,
            item.changes,
            explicit_root,
            item.task.language,
          );
          const trial = await gradeTrial(
            { ...item, workspace },
            runtime,
            join(root, `state-${item.task.task_id}-${format}`),
            { ...replaySettings, editFormat: format, fetch: replay.fetch },
          );
          const failure = replay.evidence.find(
            ({ status }) => status === "failed",
          )?.stage;
          item.row.replay.push({
            explicit_root,
            format,
            stages: replay.evidence,
            trial: {
              ...trial,
              category:
                trial.verifier.status === "error"
                  ? "verification"
                  : (failure ?? trial.category),
            },
          });
        }
      }
    }
    const trials = rows.flatMap(({ trial, replay }) =>
      trial ? [trial] : (replay?.map((entry) => entry.trial) ?? []),
    );
    const solved = trials.filter(({ solved }) => solved === true).length;
    const scored = trials.filter(
      ({ solved }) => typeof solved === "boolean",
    ).length;
    const expectedTrials =
      rows.length * (mode.kind === "replay" ? MARS_EDIT_FORMATS.length : 1);
    const failureCounts = {
      tool_use: 0,
      edits: 0,
      context: 0,
      verification: 0,
    };
    for (const { category } of trials) if (category) failureCounts[category]++;
    return {
      schema: "mars.real-bug-report/v1",
      mode: mode.kind,
      simulated: mode.kind === "replay",
      suite_sha256: suite.sha256,
      split_id: suite.manifest.split_id,
      model:
        mode.kind === "live"
          ? {
              ...mode.model.provider,
              budget: mode.model.budget,
              context_window: mode.model.contextWindow,
              seed: mode.model.seed,
              pricing: mode.model.pricing,
              limits: mode.model.limits,
              // Provider HTTP requests made by this run, retries included;
              // never conflated with scripted replay, which stays simulated.
              requests:
                (metered?.count() ?? 0) - (mode.model.resumedRequests ?? 0),
              // Requests prior runs of this capped budget already consumed.
              resumed_requests: mode.model.resumedRequests ?? 0,
              // Cumulative spend against the same hard cap across all runs.
              cumulative_requests: metered?.count() ?? 0,
            }
          : null,
      oracle_validated: oraclesValidated,
      solved,
      scored,
      // Trials marked unscored for infrastructure reasons (cap interruption
      // or provider rejection) — never counted as repair failures.
      unscored: trials.filter(({ solved }) => solved === null).length,
      // A blocked replay leaves one trial unrun per edit format, not per task.
      unrun: expectedTrials - trials.length,
      total: rows.length,
      expected_trials: expectedTrials,
      solve_rate: scored === expectedTrials ? solved / scored : null,
      failure_counts: failureCounts,
      // Live only: provider rejections before any answer was generated;
      // these trials are unscored and excluded from failure_counts.
      provider_errors: mode.kind === "live" ? providerErrors : null,
      tasks: rows,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function gradeTrial(
  {
    workspace,
    files,
    task,
  }: { workspace: string; files: string[]; task: RealBugTask },
  runtime: BugRuntime,
  state: string,
  live: ModelSettings,
): Promise<NonNullable<Row["trial"]>> {
  const started = performance.now();
  const snapshot = () =>
    Promise.all(
      files.map(async (path) => sha256(await readFile(join(workspace, path)))),
    );
  const before = await snapshot();
  const result = await runRealBugAgent({
    ...live,
    node: runtime.node,
    workspace,
    files,
    task,
    state,
  }).catch(() => null);
  const after = await snapshot();
  const changed = before.some((digest, index) => digest !== after[index]);
  const verifier = await verifyRealBug(workspace, runtime, task);
  const { content, ...agent } = result ?? { content: "" };
  const category = classifyRealBugFailure(verifier.status, {
    changed,
    content,
    editCalls: result?.editCalls ?? 0,
    toolErrors: result?.toolErrors ?? [],
    paused: result?.status === "paused",
    ...(result?.failureCode
      ? { failureCode: result.failureCode }
      : result === null
        ? { failureCode: "sdk_error" as const }
        : {}),
  });
  return {
    // An agent that never ran (e.g. provider rejection) is unscored, not a failed repair.
    solved:
      result === null || verifier.status === "error"
        ? null
        : verifier.status === "passed",
    category,
    changed,
    agent: result
      ? (agent as NonNullable<NonNullable<Row["trial"]>["agent"]>)
      : null,
    verifier,
    elapsed_ms: Math.round(performance.now() - started),
  };
}
