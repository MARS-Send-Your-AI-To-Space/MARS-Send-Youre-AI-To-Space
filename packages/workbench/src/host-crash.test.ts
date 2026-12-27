import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function worker(
  root: string,
  phase: string,
  killed = false,
  queueLength = 8,
) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "__fixtures__", "crash-worker.ts"),
      root,
      phase,
      String(queueLength),
    ],
    {
      stderr: "pipe",
      stdout: "ignore",
    },
  );
  const [code, errors] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (killed && child.signalCode === "SIGKILL") return;
  if (killed || code !== 0)
    throw new Error(`${phase}: unexpected exit ${code} ${errors}`);
}

async function withTask(
  run: (root: string, read: (name: string) => Promise<string>) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "mars-crash-"));
  try {
    for (const dir of ["host", "source", ".mars"])
      await mkdir(join(root, dir), { mode: 0o700 });
    await writeFile(join(root, "source", "seed"), "fixture");
    await writeFile(
      join(root, ".mars", "models.json"),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: "fixture",
            kind: "openai-compatible",
            baseUrl: "https://fixture.invalid/v1",
          },
        ],
        models: [
          {
            id: "fixture/free",
            providerId: "fixture",
            model: "stub",
            capabilities: {
              tools: true,
              vision: false,
              contextWindow: 524288,
            },
            pricing: { free: true },
          },
        ],
        routes: { default: ["fixture/free"] },
        policy: { allowPaid: false },
      }),
    );
    await run(root, (name) => readFile(join(root, name), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "SIGKILL after session binding, before the first prompt: recovery replays the launch instruction",
  () =>
    withTask(async (root, read) => {
      await worker(root, "before-prompt", true);
      await worker(root, "resume-before-prompt");
      const history = await read("history");
      expect(history).toContain("Write two files");
      expect(history).toContain("Acceptance criteria:");
      expect(history).toContain("Files exist");
      expect(history).toContain("Use the smallest change.");
      expect(history).not.toContain("Continue the task from the saved session");
    }),
  30_000,
);

test(
  "a second crash retains steering that exceeds the frozen launch model window",
  () =>
    withTask(async (root, read) => {
      await worker(root, "before-prompt", true);
      const path = join(root, ".mars", "models.json");
      const models = await readFile(path, "utf8");
      await writeFile(path, models.replace("524288", "24576"));
      await worker(root, "replay-small", true);
      await writeFile(path, models);
      await worker(root, "resume");
      const history = await read("history");
      expect(history).toContain("Write two files");
      expect(history).toContain("deferred guidance");
    }),
  30000,
);

test("replay counts admitted MCP schemas before selecting queued guidance", async () => {
  for (const count of [1, 60]) {
    await withTask(async (root, read) => {
      await worker(root, "before-prompt", true);
      const path = join(root, ".mars", "models.json");
      await writeFile(
        path,
        (await readFile(path, "utf8")).replace("524288", "49000"),
      );
      await worker(root, "replay-mcp", false, count);
      const history = await read("history");
      expect(history).toContain("Write two files");
      expect(history).toContain("mars_mcp_lookup");
      expect(history.includes("deferred guidance")).toBe(count === 1);
      if (count > 1) expect(await read("status")).toBe("paused");
    });
  }
}, 30000);

test(
  "replay keeps guidance when a frozen free fallback has room",
  () =>
    withTask(async (root, read) => {
      const path = join(root, ".mars", "models.json");
      const config = JSON.parse(await readFile(path, "utf8"));
      config.models.push({
        ...structuredClone(config.models[0]),
        id: "fixture/large",
        model: "large",
      });
      config.models[0].capabilities.contextWindow = 24576;
      config.routes.default.push("fixture/large");
      await writeFile(path, JSON.stringify(config));
      await worker(root, "before-prompt", true);
      await worker(root, "replay-fallback");
      const history = await read("history");
      expect(JSON.parse(history).model).toBe("large");
      expect(history).toContain("deferred guidance");
    }),
  30000,
);

test(
  "ordinary resume preserves steering saved during reopen across a pre-prompt crash",
  () =>
    withTask(async (root, read) => {
      await worker(root, "prepare");
      await worker(root, "race-reopen", true);
      await worker(root, "resume");
      expect(await read("history")).toContain("Saved during workspace reopen");
    }),
  30000,
);

for (const phase of ["after", "during", "final", "published", "steered"]) {
  test(
    `SIGKILL ${phase} step: reopen task and journal without duplicate writes`,
    () =>
      withTask(async (root, read) => {
        await worker(root, phase === "steered" ? "final" : phase, true);
        expect(await read("writes")).toBe("first.txt\n");
        if (phase === "after") expect(await read("commands")).toBe("fixture\n");
        await worker(root, phase === "steered" ? "confirm" : "resume");
        const continued = phase === "after" || phase === "steered";
        expect(await read("writes")).toBe(
          continued ? "first.txt\nsecond.txt\n" : "first.txt\n",
        );
        expect(await read("status")).toBe(
          phase === "during" ? "paused" : "completed",
        );
        if (continued) {
          const history = await read("history");
          if (phase === "steered")
            expect(history).toContain("Verified first write");
          if (phase === "after") {
            expect(history).toContain("Command completed");
            expect(await read("commands")).toBe("fixture\n");
          }
          expect(history).toContain("Write two files");
          expect(history).toContain("Wrote 2 bytes");
        } else {
          expect(await Bun.file(join(root, "history")).exists()).toBe(false);
        }
        if (phase === "during") {
          await worker(root, "confirm");
          expect(await read("history")).toContain("Verified first write");
          expect(await read("history")).toContain("effects are unknown");
          expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
          expect(await read("status")).toBe("completed");
        }
        expect(await read("results")).toBe(
          phase === "during" ? "paused,completed" : "completed",
        );
      }),
    30000,
  );
}

test(
  "SIGKILL after a completed checkpoint: restart repairs a failed check",
  () =>
    withTask(async (root, read) => {
      await worker(root, "final-repair", true);
      await worker(root, "resume-repair");
      const history = await read("history");
      expect(history).toContain("Finished.");
      expect(history).toContain("Host verification found failures");
      expect(history).not.toContain("Error: second.txt is missing");
      expect(history).not.toContain("Continue the task from the saved session");
      expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
      expect(await read("verdicts")).toBe("failed,passed");
      expect(await read("status")).toBe("completed");
    }),
  30_000,
);

test(
  "SIGKILL after a completed checkpoint: a repair setup timeout preserves the answer and failed verdict",
  () =>
    withTask(async (root, read) => {
      await worker(root, "final-repair", true);
      await worker(root, "resume-repair-deadline");
      expect(await read("setup")).toBe("started");
      expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      expect(await read("verdicts")).toBe("failed");
      expect(await read("status")).toBe("completed");
      const artifacts = JSON.parse(await read("artifacts"));
      expect(artifacts).toContain("Finished.");
      expect(artifacts).toContain("ok");
    }),
  30_000,
);

test(
  "SIGKILL collecting a local result: restart finishes once without opening a runtime",
  () =>
    withTask(async (root, read) => {
      await worker(root, "local", true);
      for (let attempt = 0; attempt < 2; attempt++) {
        await worker(root, "reopen");
        expect(await read("results")).toBe("completed");
        expect(await read("writes")).toBe("first.txt\n");
      }
    }),
  30000,
);

test(
  "SIGKILL during a steered write: pre-crash queued instructions cannot unlock an uncertain effect",
  () =>
    withTask(async (root, read) => {
      await worker(root, "prepare");
      expect(await read("status")).toBe("paused");
      await worker(root, "queued", true);
      await worker(root, "resume");
      expect(await read("status")).toBe("paused");
      expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      expect(await read("writes")).toBe("first.txt\n");
      await worker(root, "confirm");
      const history = await read("history");
      expect(history).toContain("Verified first write");
      for (let i = 0; i < 8; i++)
        expect(history.split(`instruction-${i}:`)).toHaveLength(2);
      expect(await read("status")).toBe("completed");
      expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
      expect(await read("results")).toBe("paused,paused,completed");
    }),
  30000,
);

test(
  "SIGKILL after moving a written file by patch: steering can restore the original path",
  () =>
    withTask(async (root, read) => {
      await worker(root, "patch", true);
      expect(await read("writes")).toBe("first.txt\nmoved.txt\n");
      await worker(root, "restore");
      expect(await read("history")).toContain("Restore the original first.txt");
      expect(await read("writes")).toBe(
        "first.txt\nmoved.txt\nfirst.txt\nsecond.txt\n",
      );
      expect(await read("status")).toBe("completed");
    }),
  30000,
);

test(
  "SIGKILL after dispatching a recovered batch: do not resend it on the next restart",
  () =>
    withTask(async (root, read) => {
      await worker(root, "prepare");
      await worker(root, "queued-after", true);
      await worker(root, "queued-dispatched", true);
      await worker(root, "confirm");
      const history = await read("history");
      for (let i = 0; i < 8; i++)
        expect(history.split(`instruction-${i}:`)).toHaveLength(2);
      expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
      expect(await read("results")).toBe("paused,completed");
    }),
  30000,
);

test(
  "SIGKILL before publishing the first uncertainty pause: never discard the undispatched batch",
  () =>
    withTask(async (root, read) => {
      await worker(root, "prepare");
      await worker(root, "queued", true);
      await worker(root, "pause-unpublished", true);
      await worker(root, "resume");
      expect(await read("status")).toBe("paused");
      expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      await worker(root, "confirm");
      const history = await read("history");
      expect(history.split("instruction-7:")).toHaveLength(2);
      expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
      expect(await read("results")).toBe("paused,paused,completed");
    }),
  30000,
);

test(
  "SIGKILL publishing an uncertainty pause: another restart does not publish it twice",
  () =>
    withTask(async (root, read) => {
      await worker(root, "during", true);
      await worker(root, "pause-published", true);
      await worker(root, "resume");
      expect(await read("results")).toBe("paused");
      expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      expect(await read("writes")).toBe("first.txt\n");
    }),
  30000,
);

test(
  "SIGKILL twice with a full backlog: retain deferred steering and deliver new guidance before resuming",
  () =>
    withTask(async (root, read) => {
      await worker(root, "prepare");
      await worker(root, "queued", true, 15);
      await worker(root, "pause-published", true);
      await worker(root, "resume");
      expect(await read("results")).toBe("paused,paused");
      expect(await Bun.file(join(root, "history")).exists()).toBe(false);
      await worker(root, "confirm");
      const first = await read("history");
      expect(first).toContain("Verified first write");
      expect(first).toContain("instruction-13:");
      expect(first).not.toContain("instruction-14:");
      expect(await read("status")).toBe("paused");
      await worker(root, "drain");
      const history = await read("history");
      for (let i = 0; i < 15; i++)
        expect(history.split(`instruction-${i}:`)).toHaveLength(2);
      expect(history.split("Verified first write")).toHaveLength(2);
      expect(await read("status")).toBe("completed");
      expect(await read("writes")).toBe("first.txt\nsecond.txt\n");
    }),
  60000,
);
