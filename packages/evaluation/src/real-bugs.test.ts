import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRealBugSuite } from "./real-bug-suite";
import {
  classifyRealBugFailure,
  formatSelectionMessage,
  isProviderRejection,
  PILOT_SIZE,
  resolveRealBugProvider,
  retryAfterSeconds,
  runRealBugAgent,
  selectRealBugTasks,
  unscoredTrial,
  validateResumeReport,
} from "./real-bugs";

test("task selection is preselection-order stable and reports omissions", async () => {
  const ids = ["b-two", "a-one", "c-three"];
  // --pilot takes the first ids in lexicographic order, fixed before scoring.
  const pilot = selectRealBugTasks(ids, { pilot: true });
  expect(pilot?.chosen).toEqual(ids.sort().slice(0, PILOT_SIZE));
  expect(pilot?.omitted).toEqual([]);
  // --tasks deduplicates repeats and reports every omitted id.
  const explicit = selectRealBugTasks(ids, { tasks: "a-one, a-one ,c-three" });
  expect(explicit?.chosen).toEqual(["a-one", "c-three"]);
  expect(explicit?.omitted).toEqual(["b-two"]);
  expect(formatSelectionMessage(explicit!)).toBe(
    "Preselected tasks: a-one, c-three (omitted: b-two)",
  );
  expect(() =>
    selectRealBugTasks(ids, { pilot: true, tasks: "a-one" }),
  ).toThrow("either --pilot or --tasks");
  expect(() => selectRealBugTasks(ids, { tasks: " , " })).toThrow(
    "at least one id",
  );
  expect(() => selectRealBugTasks(ids, { tasks: "nope" })).toThrow(
    "Unknown task: nope",
  );
});

test("tool use, tool errors or edits disqualify provider-rejection classification", () => {
  const base = {
    solved: false as boolean | null,
    agent: {
      failureCode: "provider_error",
      usage: { output_tokens: 0 },
      editCalls: 0,
      toolErrors: [] as string[],
      toolCalls: {} as Record<string, number>,
    },
  };
  expect(isProviderRejection(base)).toBe(true);
  expect(
    isProviderRejection({
      ...base,
      agent: { ...base.agent, editCalls: 1 },
    }),
  ).toBe(false);
  expect(
    isProviderRejection({
      ...base,
      agent: { ...base.agent, toolErrors: ["mars_edit"] },
    }),
  ).toBe(false);
  expect(
    isProviderRejection({
      ...base,
      agent: { ...base.agent, toolCalls: { mars_grep: 1 } },
    }),
  ).toBe(false);
});

test("resume accepts a strict round-trip report and rejects malformed ones", async () => {
  const { realBugReportSchema } = await import("./real-bugs");
  const trial = {
    solved: true,
    category: null,
    changed: true,
    elapsed_ms: 1200,
    verifier: { status: "passed", stdout: "ok" },
    agent: { toolCalls: { mars_edit: 1 } },
    requests: 5,
  };
  const report = {
    schema: "mars.real-bug-report/v1",
    mode: "live",
    suite_sha256: "abc",
    split_id: "s1",
    model: {
      model: "vendor/model:free",
      baseUrl: "https://openrouter.ai/api/v1",
      keyEnv: "OPENROUTER_API_KEY",
      seed: 42,
      context_window: 65536,
      budget: {
        max_tokens: 200000,
        max_usd: 0,
        max_duration_ms: 180000,
        max_depth: 0,
        max_concurrency: 1,
      },
      pricing: { free: true },
      cumulative_requests: 17,
    },
    tasks: [{ task_id: "a-one", trial }],
  };
  const parsed = realBugReportSchema.parse(report);
  // A legitimate live report round-trips whole: validation-critical fields
  // and the full trial evidence all survive.
  expect(parsed.mode).toBe("live");
  expect(parsed.suite_sha256).toBe("abc");
  expect(parsed.model?.cumulative_requests).toBe(17);
  expect(parsed.tasks[0]?.trial?.solved).toBe(true);
  expect((parsed.tasks[0]?.trial as Record<string, unknown>).requests).toBe(5);
  // Malformed evidence never passes: missing verdict fields, wrong enums
  // or stripped validation fields all fail at parse time. (A non-live mode
  // parses but is rejected by the CLI before validation.)
  expect(realBugReportSchema.parse({ ...report, mode: "replay" }).mode).toBe(
    "replay",
  );
  for (const bad of [
    { ...report, schema: "other/v9" },
    { ...report, tasks: [{ task_id: "a-one", trial: { solved: true } }] },
    {
      ...report,
      tasks: [{ task_id: "a-one", trial: { ...trial, category: "nope" } }],
    },
    {
      ...report,
      tasks: [
        { task_id: "a-one", trial: { ...trial, verifier: { status: "nope" } } },
      ],
    },
  ])
    expect(() => realBugReportSchema.parse(bad)).toThrow();
});

test("meteredFetch works end-to-end against a real loopback server", async () => {
  const { createServer } = await import("node:http");
  const { meteredFetch } = await import("./real-bugs");
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    if (hits === 1) {
      res.writeHead(429, { "retry-after": "1" });
      res.end("limited");
    } else {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const metered = meteredFetch({ maxRequests: 5, callsPerMinute: 600 });
    const res = await metered.fetch(`http://127.0.0.1:${address.port}/v1/x`);
    expect(res.status).toBe(200);
    expect(hits).toBe(2);
    expect(metered.count()).toBe(2);
    expect(metered.rejections()).toBe(0);
  } finally {
    server.close();
  }
});

test("replay regions are unique as raw substrings, even for pure insertions", async () => {
  const { editRegion } = await import("./real-bug-replay");
  // Mirrors multidict-copy: inserting a method before a repeated `def` line.
  const before = [
    "class A:",
    "    def run(self):",
    "        pass",
    "",
    "    def tail(self):",
    "        pass",
    "",
    "class B:",
    "",
    "    def tail(self):",
    "        pass",
    "",
  ].join("\n");
  const inserted = "    def added(self):\n        return 1\n\n";
  const after = before.replace(
    "\n    def tail(self):\n        pass\n\nclass B:",
    `\n${inserted}    def tail(self):\n        pass\n\nclass B:`,
  );
  const region = editRegion({ path: "x.py", before, after });
  const needle = region.oldLines.join("\n");
  let occurrences = 0;
  for (let at = -1; ; ) {
    at = before.indexOf(needle, at + 1);
    if (at < 0) break;
    occurrences++;
  }
  expect(occurrences).toBe(1);
});

test("pinned cases each have one oracle and the pilot spans every language", async () => {
  const { guard, manifest, oracle } = await loadRealBugSuite();
  const ids = manifest.tasks.map(({ task_id }) => task_id);
  const cases = [
    ...(await readFile(oracle, "utf8")).matchAll(
      /^ {4}def test_(\w+)\(self\):/gm,
    ),
  ].map((match) => match[1]?.replaceAll("_", "-"));
  expect(cases.sort()).toEqual([...ids].sort());
  expect(ids.length).toBeGreaterThanOrEqual(30);
  const pilot = selectRealBugTasks(ids, { pilot: true });
  const split = guard.split();
  expect(split.tasks.map(({ domain }) => domain)).toEqual(
    manifest.tasks.map(({ language }) => `code/${language}`),
  );
  const domains = split.tasks
    .filter(({ task_id }) => pilot?.chosen.includes(task_id))
    .map(({ domain }) => domain);
  expect(new Set(domains)).toEqual(
    new Set(["code/python", "code/javascript", "code/c", "code/perl"]),
  );
});

test("the suite is held out by task and normalized request", async () => {
  const { guard, manifest } = await loadRealBugSuite();
  const [first, second] = manifest.tasks;
  if (!first || !second) throw new Error("Fixture is incomplete");
  expect(
    guard.findLeakage({
      task_ids: [first.task_id],
      requests: [second.request.toUpperCase()],
    }),
  ).toEqual([
    { task_id: first.task_id, reason: "training-task" },
    { task_id: second.task_id, reason: "training-request" },
  ]);
});

test("provider defaults to OpenRouter and requires an explicit key name for custom endpoints", () => {
  const env = { OPENROUTER_API_KEY: "fixture", EVAL_KEY: "fixture" };
  expect(resolveRealBugProvider({ model: "vendor/model" }, env)).toEqual({
    model: "vendor/model",
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
  });
  expect(
    resolveRealBugProvider(
      {
        model: "local",
        baseUrl: "http://127.0.0.1:8000/v1",
        keyEnv: "EVAL_KEY",
      },
      env,
    ).keyEnv,
  ).toBe("EVAL_KEY");
  expect(() =>
    resolveRealBugProvider(
      { model: "local", baseUrl: "https://provider.invalid/v1" },
      env,
    ),
  ).toThrow("requires --key-env");
  expect(() =>
    resolveRealBugProvider(
      {
        model: "local",
        baseUrl: "http://provider.invalid/v1",
        keyEnv: "EVAL_KEY",
      },
      env,
    ),
  ).toThrow("HTTPS");
  expect(() => resolveRealBugProvider({ model: "vendor/model" }, {})).toThrow(
    "OPENROUTER_API_KEY",
  );
});

test("red oracle results classify by observable failure evidence", () => {
  const clean = { changed: false, toolErrors: [], editCalls: 0, content: "" };
  expect(classifyRealBugFailure("passed", clean)).toBeNull();
  expect(classifyRealBugFailure("error", clean)).toBe("verification");
  expect(
    classifyRealBugFailure("failed", {
      ...clean,
      failureCode: "budget_exhausted",
    }),
  ).toBe("context");
  expect(
    classifyRealBugFailure("failed", { ...clean, toolErrors: ["mars_read"] }),
  ).toBe("tool_use");
  expect(classifyRealBugFailure("failed", { ...clean, editCalls: 1 })).toBe(
    "edits",
  );
  expect(classifyRealBugFailure("failed", { ...clean, changed: true })).toBe(
    "edits",
  );
  expect(
    classifyRealBugFailure("failed", {
      ...clean,
      content: "<function=mars_write>",
    }),
  ).toBe("tool_use");
  expect(classifyRealBugFailure("failed", clean)).toBe("context");
});

function sse(delta: Record<string, unknown>, reason = "stop") {
  return new Response(
    [
      `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 200, completion_tokens: 50 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("real MARS runtime handles tool calls without seeing the oracle or fix", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-real-bugs-test-"));
  const provider = {
    model: "test/model",
    baseUrl: "https://fixture.invalid/v1",
    keyEnv: "REAL_BUG_TEST_KEY",
  };
  const calls: string[] = [];
  const task = (await loadRealBugSuite()).manifest.tasks[0];
  if (!task) throw new Error("Fixture is incomplete");
  try {
    await mkdir(join(root, "candidate"));
    await writeFile(join(root, "candidate", "bug.py"), "return_value = 0\n");
    const result = await runRealBugAgent({
      task,
      workspace: join(root, "candidate"),
      state: join(root, "state"),
      files: ["bug.py"],
      provider,
      env: { REAL_BUG_TEST_KEY: "fixture" },
      budget: {
        max_tokens: 100_000,
        max_usd: 0,
        max_duration_ms: 25_000,
        max_depth: 0,
        max_concurrency: 1,
      },
      contextWindow: 65536,
      seed: 5,
      pricing: { free: true },
      fetch: async (url, init) => {
        expect(url).toBe("https://fixture.invalid/v1/chat/completions");
        calls.push(String(init?.body));
        if (calls.length > 2) return sse({ content: "Fixed." });
        const name = calls.length === 1 ? "mars_read" : "mars_write";
        const args =
          calls.length === 1
            ? { path: "../oracle.py" }
            : { path: "bug.py", content: "return_value = 1\n" };
        return sse(
          {
            tool_calls: [
              {
                index: 0,
                id: `call_${calls.length}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          "tool_calls",
        );
      },
    });
    expect(result.status).toBe("completed");
    expect(result.toolErrors).toEqual(["mars_read"]);
    expect(result.editCalls).toBe(1);
    expect(await readFile(join(root, "candidate", "bug.py"), "utf8")).toBe(
      "return_value = 1\n",
    );
    expect(calls).toHaveLength(3);
    expect(calls.join("")).not.toContain(task.fix);
    expect(calls.join("")).not.toContain(task.parent);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("meteredFetch hard-caps requests and paces calls", async () => {
  const { meteredFetch } = await import("./real-bugs");
  const seen: number[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const metered = meteredFetch(
    { maxRequests: 3, callsPerMinute: 60 },
    async (_input, init) => {
      seen.push(Date.now());
      inits.push(init);
      return new Response("ok");
    },
  );
  await metered.fetch("https://x.invalid/");
  await metered.fetch("https://x.invalid/");
  await metered.fetch("https://x.invalid/");
  expect(metered.count()).toBe(3);
  expect(metered.exhausted()).toBe(false);
  expect(seen[1]! - seen[0]!).toBeGreaterThanOrEqual(999);
  // Every counted request refuses redirects, so no hop can evade the cap.
  expect(inits.every((init) => init?.redirect === "manual")).toBe(true);
  await expect(metered.fetch("https://x.invalid/")).rejects.toThrow(
    "request cap",
  );
  expect(metered.count()).toBe(3);
  expect(metered.exhausted()).toBe(true);
});

test("meteredFetch distinguishes HTTP rejections from validated replies", async () => {
  const { meteredFetch } = await import("./real-bugs");
  const metered = meteredFetch(
    { maxRequests: 10, callsPerMinute: 600 },
    async (input) =>
      new Response("x", {
        status: input.includes("limited") ? 429 : 200,
        headers: { "retry-after": "0" },
      }),
  );
  await metered.fetch("https://x.invalid/ok");
  expect(metered.rejections()).toBe(0);
  await metered.fetch("https://x.invalid/limited");
  // Retries exhausted at 429: one unrecovered rejection.
  expect(metered.rejections()).toBe(1);
  // A malformed reply arrives as HTTP 200: not a rejection, stays scored.
  await metered.fetch("https://x.invalid/malformed");
  expect(metered.rejections()).toBe(1);
});

test("meteredFetch retries 429 honoring Retry-After within the same cap", async () => {
  const { meteredFetch } = await import("./real-bugs");
  let calls = 0;
  const metered = meteredFetch(
    { maxRequests: 10, callsPerMinute: 600 },
    async () => {
      calls++;
      return new Response("x", {
        status: calls < 2 ? 429 : 200,
        headers: { "retry-after": "1" },
      });
    },
  );
  const res = await metered.fetch("https://x.invalid/");
  expect(res.status).toBe(200);
  // One rejected attempt plus the successful retry: two counted requests,
  // but a recovered 429 is not an unrecovered rejection.
  expect(calls).toBe(2);
  expect(metered.count()).toBe(2);
  expect(metered.rejections()).toBe(0);
  // A persistently limited upstream returns the 429 after the single retry.
  const stuck = meteredFetch(
    { maxRequests: 10, callsPerMinute: 600 },
    async () => {
      calls++;
      return new Response("x", {
        status: 429,
        headers: { "retry-after": "1" },
      });
    },
  );
  const limited = await stuck.fetch("https://x.invalid/");
  expect(limited.status).toBe(429);
  expect(stuck.count()).toBe(2);
  expect(stuck.rejections()).toBe(1);
});

test("a resumed meter starts from prior spend, never a fresh budget", async () => {
  const { meteredFetch } = await import("./real-bugs");
  let calls = 0;
  const metered = meteredFetch(
    { maxRequests: 50, callsPerMinute: 600 },
    async () => {
      calls++;
      return new Response("ok", { status: 200 });
    },
    48,
  );
  expect(metered.count()).toBe(48);
  await metered.fetch("https://x.invalid/");
  await metered.fetch("https://x.invalid/");
  expect(calls).toBe(2);
  await expect(metered.fetch("https://x.invalid/")).rejects.toThrow(
    "Live request cap reached",
  );
  expect(calls).toBe(2);
  expect(metered.count()).toBe(50);
  expect(metered.exhausted()).toBe(true);
});

test("resume validation rejects mixed or stale scores", () => {
  const budget = {
    max_tokens: 200000,
    max_usd: 0,
    max_duration_ms: 180000,
    max_depth: 0,
    max_concurrency: 1,
  };
  const model = {
    model: "vendor/model:free",
    baseUrl: "https://openrouter.ai/api/v1",
    seed: 42,
    context_window: 65536,
    budget,
    pricing: { free: true },
  };
  const prior = { suite_sha256: "abc", split_id: "s1", model };
  // Exact agreement validates.
  validateResumeReport(prior, { suite_sha256: "abc", split_id: "s1", model });
  expect(() =>
    validateResumeReport(
      { ...prior, model: null },
      { suite_sha256: "abc", split_id: "s1", model },
    ),
  ).toThrow("not a live run");
  // A different model, suite revision, seed, budget or pricing never mixes.
  for (const changed of [
    { ...prior, suite_sha256: "zzz" },
    { ...prior, split_id: "s2" },
    { ...prior, model: { ...model, model: "other/model" } },
    { ...prior, model: { ...model, seed: 43 } },
    { ...prior, model: { ...model, budget: { ...budget, max_tokens: 1 } } },
    { ...prior, model: { ...model, pricing: { free: false } } },
  ])
    expect(() =>
      validateResumeReport(changed, {
        suite_sha256: "abc",
        split_id: "s1",
        model,
      }),
    ).toThrow("Resume mismatch");
});

test("cap-interrupted trials contribute neither score nor failure totals", () => {
  const failed = unscoredTrial({
    solved: false,
    category: "edits" as string | null,
  });
  expect(failed.solved).toBeNull();
  expect(failed.category).toBeNull();
  // A genuinely solved trial is never rewritten.
  const solved = { solved: true, category: null as string | null };
  expect(unscoredTrial(solved)).toBe(solved);
  // Aggregation invariant: only non-null categories count toward failures.
  const trials = [
    { solved: false, category: "edits" as string | null },
    failed,
  ];
  const counts: Record<string, number> = {};
  for (const { category } of trials) if (category) counts[category] = 1;
  expect(counts).toEqual({ edits: 1 });
});

test("provider rejections with no generated answer are unscored", () => {
  const rejected = {
    solved: false,
    category: "tool_use" as string | null,
    agent: {
      failureCode: "provider_error",
      usage: { output_tokens: 0 },
      editCalls: 0,
      toolErrors: [] as string[],
      toolCalls: {} as Record<string, number>,
    },
  };
  expect(isProviderRejection(rejected)).toBe(true);
  const cleared = unscoredTrial(rejected);
  expect(cleared.solved).toBeNull();
  expect(cleared.category).toBeNull();
  // An answer was generated: a scored model failure, not a rejection.
  expect(
    isProviderRejection({
      ...rejected,
      agent: { ...rejected.agent, usage: { output_tokens: 5 } },
    }),
  ).toBe(false);
  // Streamed tool activity means the reply reached the model: scored.
  expect(
    isProviderRejection({
      ...rejected,
      agent: { ...rejected.agent, toolCalls: { mars_write: 1 } },
    }),
  ).toBe(false);
  expect(
    isProviderRejection({
      ...rejected,
      agent: { ...rejected.agent, toolErrors: ["mars_write"] },
    }),
  ).toBe(false);
  // A real failed repair by the model stays scored.
  expect(isProviderRejection({ ...rejected, agent: {} })).toBe(false);
});

test("a missing Retry-After header falls back to five seconds, never zero", () => {
  expect(retryAfterSeconds(null)).toBe(5);
  expect(retryAfterSeconds("")).toBe(5);
  expect(retryAfterSeconds("junk")).toBe(5);
  expect(retryAfterSeconds("0")).toBe(0);
  expect(retryAfterSeconds("7")).toBe(7);
  const soon = retryAfterSeconds(new Date(Date.now() + 2000).toUTCString());
  expect(soon).toBeGreaterThan(0);
  expect(soon).toBeLessThanOrEqual(2);
  expect(retryAfterSeconds(new Date(Date.now() - 2000).toUTCString())).toBe(0);
});

test("retries honor HTTP-date cooldowns and never retry inside them", async () => {
  const { meteredFetch } = await import("./real-bugs");
  const started = Date.now();
  const metered = meteredFetch(
    { maxRequests: 10, callsPerMinute: 600 },
    async () =>
      new Response("x", {
        status: 429,
        // One second from now, as an HTTP-date.
        headers: { "retry-after": new Date(Date.now() + 2000).toUTCString() },
      }),
  );
  const res = await metered.fetch("https://x.invalid/");
  expect(res.status).toBe(429);
  // The single retry waited out the full cooldown before attempting.
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  // A cooldown beyond five minutes is never violated: no retry at all.
  let calls = 0;
  const distant = meteredFetch(
    { maxRequests: 10, callsPerMinute: 600 },
    async () => {
      calls++;
      return new Response("x", {
        status: 429,
        headers: { "retry-after": "600" },
      });
    },
  );
  await distant.fetch("https://x.invalid/");
  expect(calls).toBe(1);
  // A never-retried cooldown is still an unrecovered rejection, so the
  // trial is unscored rather than counted as a failed repair.
  expect(distant.rejections()).toBe(1);
});
