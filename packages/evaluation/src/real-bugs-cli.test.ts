import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARS_EDIT_FORMATS } from "@mars/execution";
import { prepareBugRuntime, runBugSandbox } from "./real-bug-sandbox";
import { loadRealBugSuite, REAL_BUG_REPOSITORIES } from "./real-bug-suite";
import { runRealBugSuite } from "./real-bugs";

// End-to-end CLI regression: the real script saves a live report against a
// loopback mock provider and then consumes it with --resume. Requires the
// documented Linux prerequisites (root or a delegated cgroup v2 subtree,
// bubblewrap, and the pinned fixture clones); skipped otherwise. Makes no
// external requests.
const repos = process.env.MARS_EVAL_REPOS ?? "/tmp/eval-repos";
const cgroupBase = process.env.MARS_EVAL_CGROUP ?? "/sys/fs/cgroup";
const prerequisites = () => {
  if (process.getuid?.() !== 0 && !process.env.MARS_EVAL_CGROUP) return false;
  const probe = join(cgroupBase, ".mars-cli-test-probe");
  try {
    mkdirSync(probe);
    rmdirSync(probe);
  } catch {
    return false;
  }
  return existsSync("/usr/bin/bwrap");
};
const canSandbox = prerequisites();
const canRun =
  canSandbox &&
  Object.keys(REAL_BUG_REPOSITORIES).every((name) =>
    existsSync(join(repos, name)),
  );

const repoRoot = join(import.meta.dir, "../../..");

test.skipIf(!canSandbox || !Bun.which("node"))(
  "Node starts in the JavaScript sandbox without mounting the private oracle",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-real-bug-node-"));
    try {
      const { node } = await prepareBugRuntime(root, await loadRealBugSuite());
      const workspace = join(root, "candidate");
      await mkdir(workspace);
      const result = await runBugSandbox(
        workspace,
        [
          "node",
          "--jitless",
          "-p",
          "require('node:fs').existsSync('/oracle.py')",
        ],
        { language: "javascript", node, signal: AbortSignal.timeout(10_000) },
      );
      expect(result.exit_code).toBe(0);
      expect(result.stdout.trim()).toBe("false");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

test("offline CLI names only the missing checkouts needed by selected tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-real-bug-missing-"));
  try {
    const result = Bun.spawnSync([
      process.execPath,
      join(repoRoot, "packages/evaluation/scripts/real-bugs.ts"),
      "--dry-run",
      "--repos",
      root,
      "--out",
      join(root, "report.json"),
      "--tasks",
      "array-end-count,block-indentation",
    ]);
    const stderr = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain(REAL_BUG_REPOSITORIES.underscore);
    expect(stderr).toContain(REAL_BUG_REPOSITORIES["YAML-Tiny"]);
    expect(stderr).not.toContain(REAL_BUG_REPOSITORIES.boltons);
    expect(stderr).not.toContain(REAL_BUG_REPOSITORIES.cJSON);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(!existsSync(join(repos, "underscore")))(
  "blocked controls leave one unrun replay per edit format",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-real-bug-blocked-"));
    try {
      const out = join(root, "report.json");
      const result = Bun.spawnSync(
        [
          process.execPath,
          join(repoRoot, "packages/evaluation/scripts/real-bugs.ts"),
          "--replay",
          "--tasks",
          "invoke-receiver",
          "--repos",
          repos,
          "--out",
          out,
        ],
        { env: { ...process.env, MARS_EVAL_CGROUP: root } },
      );
      expect(result.exitCode).toBe(1);
      const report = JSON.parse(await readFile(out, "utf8"));
      expect(report.oracle_validated).toBe(false);
      expect(report.tasks[0].oracle.parent.status).toBe("error");
      expect(report.scored).toBe(0);
      expect(report.unscored).toBe(0);
      expect(report.unrun).toBe(MARS_EDIT_FORMATS.length);
      expect(report.solve_rate).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

test.skipIf(!canRun)(
  "every pinned parent fails, its fix passes and all replay tools reproduce the fix offline",
  async () => {
    const suite = await loadRealBugSuite();
    const report = await runRealBugSuite(suite, repos, { kind: "replay" });
    expect(report.model).toBeNull();
    expect(report.oracle_validated).toBe(true);
    expect(report.solved).toBe(
      suite.manifest.tasks.length * MARS_EDIT_FORMATS.length,
    );
    for (const row of report.tasks) {
      expect(row.replay?.map(({ format }) => format)).toEqual([
        ...MARS_EDIT_FORMATS,
      ]);
      for (const replay of row.replay ?? []) {
        expect(replay.stages.at(-1)?.stage).toBe("verification");
        expect(replay.stages.every(({ status }) => status === "passed")).toBe(
          true,
        );
        expect(replay.trial.changed).toBe(true);
        expect(replay.trial.verifier.status).toBe("passed");
      }
    }
  },
  240_000,
);

test.skipIf(!canRun)(
  "CLI saves a live report against a loopback mock and resumes it",
  async () => {
    const { createServer } = await import("node:http");
    const root = await mkdtemp(join(tmpdir(), "mars-real-bug-cli-"));
    const requests: string[] = [];
    let hits = 0;
    const server = createServer(async (req, res) => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end();
        return;
      }
      hits++;
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = {
        choices: [
          { delta: { content: "No changes needed." }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const run = async (extra: string[]) => {
        const proc = Bun.spawn(
          [
            process.execPath,
            "packages/evaluation/scripts/real-bugs.ts",
            "--live",
            "--tasks",
            "bits-width,invoke-receiver,compare-array-length,block-indentation",
            "--model",
            "mock/model",
            "--base-url",
            baseUrl,
            "--key-env",
            "EVAL_MOCK_KEY",
            "--free",
            "--repos",
            repos,
            "--max-requests",
            "6",
            "--calls-per-minute",
            "60",
            ...extra,
          ],
          {
            cwd: repoRoot,
            env: { ...process.env, EVAL_MOCK_KEY: "test-key" },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { stdout, stderr, exitCode };
      };

      // First run: a real live report against the loopback mock provider.
      const first = await run(["--out", join(root, "run1.json")]);
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain("Coverage: 4/4 scored, 0 unscored");
      for (const command of [
        "python3 -B",
        "node --jitless",
        "gcc -std=c99",
        "perl -Ilib",
      ]) {
        expect(requests.some((body) => body.includes(command))).toBe(true);
      }
      const report1 = JSON.parse(
        await readFile(join(root, "run1.json"), "utf8"),
      );
      expect(report1.mode).toBe("live");
      for (const row of report1.tasks) {
        expect(row.trial.solved).toBe(false);
        expect(requests.join("")).not.toContain(row.fix);
      }
      expect(requests.join("")).not.toContain("/oracle.py");
      expect(report1.model.cumulative_requests).toBeGreaterThanOrEqual(1);
      expect(report1.tasks[0].trial).toBeTruthy();
      expect(typeof report1.tasks[0].trial.solved).toBe("boolean");
      const scoredRequests = report1.model.cumulative_requests;
      const hitsAfterFirst = hits;
      expect(hitsAfterFirst).toBe(scoredRequests);

      // Resume: the CLI consumes its own report, carries the scored trial
      // over, and spends no further budget.
      const second = await run([
        "--out",
        join(root, "run2.json"),
        "--resume",
        join(root, "run1.json"),
      ]);
      expect(second.exitCode).toBe(0);
      const report2 = JSON.parse(
        await readFile(join(root, "run2.json"), "utf8"),
      );
      expect(report2.tasks[0].trial.resumed).toBe(true);
      expect(report2.tasks[0].trial.solved).toBe(report1.tasks[0].trial.solved);
      // Complete grading evidence survives the round trip: verifier
      // exit_code/stdout/stderr and agent detail are preserved verbatim.
      const evidence = report2.tasks[0].trial;
      expect(evidence.verifier.exit_code).toBe(
        report1.tasks[0].trial.verifier.exit_code,
      );
      expect(evidence.verifier.stdout).toBe(
        report1.tasks[0].trial.verifier.stdout,
      );
      expect(evidence.verifier.stderr).toBe(
        report1.tasks[0].trial.verifier.stderr,
      );
      expect(evidence.agent?.usage).toEqual(
        report1.tasks[0].trial.agent?.usage,
      );
      expect(report2.model.requests).toBe(0);
      expect(report2.model.resumed_requests).toBe(scoredRequests);
      expect(report2.model.cumulative_requests).toBe(scoredRequests);
      expect(hits).toBe(hitsAfterFirst);

      // A stale report never mixes: a different seed is rejected.
      const stale = await run([
        "--out",
        join(root, "run3.json"),
        "--resume",
        join(root, "run1.json"),
        "--seed",
        "43",
      ]);
      expect(stale.exitCode).toBe(1);
      expect(`${stale.stdout}${stale.stderr}`).toContain("Resume mismatch");
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
