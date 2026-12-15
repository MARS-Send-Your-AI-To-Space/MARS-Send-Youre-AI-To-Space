import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// End-to-end CLI regression: the real script saves a live report against a
// loopback mock provider and then consumes it with --resume. Requires the
// documented Linux prerequisites (root or a delegated cgroup v2 subtree,
// bubblewrap, and the pinned fixture clones); skipped otherwise. Makes no
// external requests.
const repos = process.env.MARS_EVAL_REPOS ?? "/tmp/eval-repos";
const cgroupBase = process.env.MARS_EVAL_CGROUP ?? "/sys/fs/cgroup";
const prerequisites = () => {
  if (process.getuid?.() !== 0) return false;
  const probe = join(cgroupBase, ".mars-cli-test-probe");
  try {
    mkdirSync(probe);
    rmdirSync(probe);
  } catch {
    return false;
  }
  return (
    existsSync("/usr/bin/bwrap") &&
    existsSync(join(repos, "boltons")) &&
    existsSync(join(repos, "toolz"))
  );
};
const canRun = prerequisites();

const repoRoot = join(import.meta.dir, "../../..");

test.skipIf(!canRun)(
  "CLI saves a live report against a loopback mock and resumes it",
  async () => {
    const { createServer } = await import("node:http");
    const root = await mkdtemp(join(tmpdir(), "mars-real-bug-cli-"));
    // The benchmark must run from a traversable location: as root in a user
    // namespace, the 750-permission home directory denies DAC override, so
    // the CLI is copied out of it (never relax home permissions instead).
    await Bun.$`cp -a ${repoRoot} ${join(root, "repo")}`;
    const cwd = join(root, "repo");
    let hits = 0;
    const server = createServer((req, res) => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        res.end();
        return;
      }
      hits++;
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
            "bits-width",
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
            cwd,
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
      expect(first.stdout).toContain("Coverage: 1/1 scored, 0 unscored");
      const report1 = JSON.parse(
        await readFile(join(root, "run1.json"), "utf8"),
      );
      expect(report1.mode).toBe("live");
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
