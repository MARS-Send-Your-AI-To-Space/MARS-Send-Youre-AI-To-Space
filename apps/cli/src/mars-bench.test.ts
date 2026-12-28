import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvalTaskRepository } from "@mars/evaluation";
import { runBench } from "./bench";

describe("mars bench tasks & mars-bench CLI", () => {
  test("manages evaluation tasks, detects duplicates, and matches candidate skills", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-cli-tasks-"));
    try {
      const store = join(dir, "tasks.json");
      const task1File = join(dir, "task1.json");
      const task2File = join(dir, "task2.json");
      const skillFile = join(dir, "SKILL.md");

      await writeFile(
        task1File,
        JSON.stringify({
          task_id: "origin-task",
          split: "validation",
          repository: {
            id: "repo-a",
            url: "https://github.com/example/repo-a.git",
            snapshot: { commit: "1111111111111111111111111111111111111111" },
          },
          request:
            "Fix TypeScript Bun stream cleanup on early client disconnect.",
          target_paths: ["src/stream.ts"],
          expected_outcome: {
            verification_commands: ["bun test"],
            required_tests: ["bun test"],
            acceptance_criteria: ["No leaked handles."],
            forbidden_paths: [],
          },
        }),
      );
      await writeFile(
        task2File,
        JSON.stringify({
          task_id: "unseen-task",
          split: "validation",
          repository: {
            id: "repo-a",
            url: "https://github.com/example/repo-a.git",
            snapshot: { commit: "2222222222222222222222222222222222222222" },
          },
          request:
            "Fix TypeScript Bun HTTP server socket timeout recovery under load.",
          target_paths: ["src/server.ts", "src/server.test.ts"],
          expected_outcome: {
            verification_commands: ["bun test"],
            required_tests: ["bun test"],
            acceptance_criteria: ["Timeouts recover cleanly."],
            forbidden_paths: [],
          },
        }),
      );
      await writeFile(
        skillFile,
        [
          "---",
          "name: bun-http-reliability",
          "description: Fix TypeScript Bun HTTP and stream reliability bugs",
          "---",
          "Always clean up sockets and add Bun regression tests.",
        ].join("\n"),
      );

      const broken = join(dir, "bad.json");
      await writeFile(
        broken,
        JSON.stringify({
          ...JSON.parse(await readFile(task1File, "utf8")),
          reason: "",
        }),
      );
      await expect(
        runBench(
          ["tasks", "add", "--store", store, "--task", broken],
          () => {},
        ),
      ).rejects.toThrow();
      const lines: string[] = [];
      const capture = (line: string) => lines.push(line);

      await runBench(
        ["tasks", "add", "--store", store, "--task", task1File, "--approve"],
        capture,
      );
      await runBench(
        ["tasks", "add", "--store", store, "--task", task2File, "--approve"],
        capture,
      );

      lines.length = 0;
      await runBench(["tasks", "validate", "--store", store], capture);
      const validation = JSON.parse(lines.join("\n"));
      expect(validation.clean).toBe(true);
      expect(validation.summary.approved).toBe(2);
      const repo = await EvalTaskRepository.open(store);
      const task = JSON.parse(await readFile(task2File, "utf8"));
      repo.registerTask({
        ...task,
        task_id: "dotnet",
        status: "approved",
        categorization: { language: ".NET" },
        repository: {
          ...task.repository,
          id: "dotnet",
          url: "https://github.com/example/dotnet.git",
        },
        request: "Restore serialization of nullable values in C# services.",
        target_paths: ["Model.cs"],
      });
      await repo.save();
      const digest = repo.exportHeldOutSplit("validation").guard.split().sha256;
      const lineageFile = join(dir, "train.json");
      const args = [
        "mars-bench",
        "--offline",
        "--store",
        store,
        "--out",
        join(dir, "out"),
        "--training-lineage",
        lineageFile,
      ];
      await writeFile(
        lineageFile,
        JSON.stringify({ task_ids: [], dataset_sha256s: [digest] }),
      );
      await expect(runBench(args, capture)).rejects.toThrow(
        "training lineage overlaps",
      );
      await writeFile(lineageFile, JSON.stringify({ task_ids: ["unrelated"] }));
      await runBench(args, capture);

      lines.length = 0;
      await runBench(
        [
          "tasks",
          "match",
          "--store",
          store,
          "--skill",
          skillFile,
          "--skill-name",
          "bun-http-reliability",
          "--evidence",
          "origin-task",
          "--min-tasks",
          "1",
        ],
        capture,
      );
      const selection = JSON.parse(lines.join("\n"));
      await expect(
        runBench(
          [
            "tasks",
            "match",
            "--store",
            store,
            "--skill",
            skillFile,
            "--split",
            "development",
          ],
          capture,
        ),
      ).rejects.toThrow("--split");
      expect(selection.sufficient).toBe(true);
      expect(
        selection.selected.map(
          (s: { task: { task_id: string } }) => s.task.task_id,
        ),
      ).toEqual(["unseen-task"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runs offline MARS Bench across multiple fixture repositories and writes reproducible reports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-cli-bench-"));
    try {
      const outDir = join(dir, "out");
      const lines: string[] = [];
      await runBench(
        [
          "mars-bench",
          "--offline",
          "--out",
          outDir,
          "--experiments",
          "A,B,C,F,H",
          "--seed",
          "cli-seed-1",
        ],
        (line) => lines.push(line),
      );
      expect(lines[0]).toContain("Wrote MARS Bench report");
      expect(lines[0]).toContain("SIMULATED");

      const report = JSON.parse(
        await readFile(join(outDir, "report.json"), "utf8"),
      );
      expect(report.simulated).toBe(true);
      expect(report.multi_repo).toBe(true);
      expect(Object.keys(report.experiments)).toEqual([
        "A",
        "B",
        "C",
        "F",
        "H",
      ]);
      const markdown = await readFile(join(outDir, "report.md"), "utf8");
      expect(markdown).toContain("SIMULATED");
      expect(markdown).toContain("NOT CHECKED");
      const trials = await readFile(join(outDir, "trials.jsonl"), "utf8");
      for (const line of trials.trim().split("\n"))
        expect(JSON.parse(line).simulated).toBe(true);
      const replay = join(dir, "replay");
      await runBench(
        [
          "mars-bench",
          "--offline",
          "--out",
          replay,
          "--experiments",
          "A,B,C,F,H",
          "--seed",
          "cli-seed-1",
        ],
        () => {},
      );
      expect(await readFile(join(replay, "trials.jsonl"), "utf8")).toBe(trials);
      const lineage = join(dir, "training.json");
      const args = [
        "mars-bench",
        "--offline",
        "--out",
        join(dir, "checked"),
        "--training-lineage",
        lineage,
        "--split",
        "final",
      ];
      await writeFile(
        lineage,
        JSON.stringify({ task_ids: ["ts-auth-token-expiry"] }),
      );
      await expect(runBench(args, () => {})).rejects.toThrow(
        "training lineage overlaps",
      );
      await writeFile(
        lineage,
        JSON.stringify({
          task_ids: ["other"],
          requests: [
            " FIX JWT refresh token expiry edge case in the TypeScript Express middleware and add regression tests. ",
          ],
        }),
      );
      await expect(runBench(args, () => {})).rejects.toThrow(
        "training lineage overlaps",
      );
      await writeFile(lineage, JSON.stringify({ task_ids: ["other"] }));
      await runBench(args, () => {});
      const checked = JSON.parse(
        await readFile(join(dir, "checked", "report.json"), "utf8"),
      );
      await expect(runBench(args, () => {})).rejects.toThrow(
        "existing results",
      );
      expect(checked.split).toBe("final");
      expect(checked.contamination.clean).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
