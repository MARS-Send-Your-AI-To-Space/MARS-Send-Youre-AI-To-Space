import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, sha256 } from "@mars/contracts/canonical";
import {
  createHeldOutGuard,
  HELD_OUT_SPLIT_SCHEMA,
  HeldOutTaskSchema,
  requestSha256,
} from "@mars/datasets";
import { z } from "zod";

const repository = z.enum([
  "boltons",
  "toolz",
  "underscore",
  "cJSON",
  "YAML-Tiny",
]);
type Repository = z.infer<typeof repository>;
export const REAL_BUG_REPOSITORIES = {
  boltons: "https://github.com/mahmoud/boltons.git",
  toolz: "https://github.com/pytoolz/toolz.git",
  underscore: "https://github.com/jashkenas/underscore.git",
  cJSON: "https://github.com/DaveGamble/cJSON.git",
  "YAML-Tiny": "https://github.com/Perl-Toolchain-Gang/YAML-Tiny.git",
} as const satisfies Record<Repository, string>;

// Only project package sources. Never expose build scripts, tests, or history.
const projections = {
  boltons: { language: "python", paths: ["boltons"] },
  toolz: { language: "python", paths: ["toolz"] },
  underscore: { language: "javascript", paths: ["underscore.js"] },
  cJSON: { language: "c", paths: ["cJSON.c", "cJSON.h"] },
  "YAML-Tiny": { language: "perl", paths: ["lib/YAML/Tiny.pm"] },
} as const satisfies Record<
  Repository,
  { language: string; paths: readonly string[] }
>;

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const gitSha = z.string().regex(/^[0-9a-f]{40}$/);
const manifestSchema = z
  .object({
    schema: z.literal("mars.real-bug-suite/v1"),
    split_id: HeldOutTaskSchema.shape.task_id,
    tasks: z
      .array(
        z
          .object({
            task_id: z.string().regex(/^[a-z][a-z0-9-]+$/),
            repository,
            parent: gitSha,
            fix: gitSha,
            request: HeldOutTaskSchema.shape.request,
          })
          .strict()
          .transform((task) => ({
            ...task,
            language: projections[task.repository].language,
          })),
      )
      .min(1),
  })
  .strict();

export type RealBugTask = z.infer<typeof manifestSchema>["tasks"][number];
export type RealBugSuite = Awaited<ReturnType<typeof loadRealBugSuite>>;

export async function loadRealBugSuite() {
  const manifest = manifestSchema.parse(
    JSON.parse(await readFile(fixture("real-bugs.json"), "utf8")),
  );
  for (const values of [
    manifest.tasks.map(({ fix }) => fix),
    manifest.tasks.map(({ request }) => requestSha256(request)),
  ]) {
    if (new Set(values).size !== values.length)
      throw new Error("Duplicate fix or request");
  }
  const guard = createHeldOutGuard({
    schema: HELD_OUT_SPLIT_SCHEMA,
    split_id: manifest.split_id,
    tasks: manifest.tasks.map(({ task_id, request, language }) => ({
      task_id,
      request,
      domain: `code/${language}`,
      complexity: "light",
      role: "worker",
    })),
  });
  const oracle = fixture("real-bug-oracle.py");
  return {
    manifest,
    guard,
    oracle,
    sha256: sha256(
      canonicalJson([manifest, projections, sha256(await readFile(oracle))]),
    ),
  };
}

async function command(argv: string[], cwd: string, input?: Uint8Array) {
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: input ? new Blob([Buffer.from(input)]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(`${argv[0]} ${argv[1]} failed (${code}): ${stderr.trim()}`);
  return new Uint8Array(stdout);
}

const decode = (input: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(input);

export async function projectRealBug(
  task: RealBugTask,
  checkout: string,
  workspace: string,
) {
  const git = (...args: string[]) => command(["git", ...args], checkout);
  const parents = decode(
    await git("rev-list", "--parents", "-n", "1", task.fix),
  ).trim();
  if (parents !== `${task.fix} ${task.parent}`)
    throw new Error(`Not the exact single parent of ${task.fix}`);
  const { language, paths } = projections[task.repository];
  const listing = decode(
    await git("ls-tree", "-rz", task.parent, "--", ...paths),
  );
  const allowed = new Set<string>(paths);
  const files = listing
    .split("\0")
    .filter(Boolean)
    .flatMap((entry) => {
      const [mode, path, ...extra] = entry.split("\t");
      if (!path || extra.length)
        throw new Error(`Unsafe source entry: ${entry}`);
      if (
        language === "python" &&
        (!path.endsWith(".py") || path.split("/").includes("tests"))
      )
        return [];
      if (
        !/^100(644|755) blob [a-f0-9]{40}$/.test(mode ?? "") ||
        !(language === "python"
          ? /^[a-zA-Z0-9_]+(?:\/[a-zA-Z0-9_]+)*\.py$/.test(path)
          : allowed.has(path))
      )
        throw new Error(`Unsafe source entry: ${entry}`);
      return [path];
    });
  if (!files.length || (language !== "python" && files.length !== allowed.size))
    throw new Error(`Incomplete source projection for ${task.repository}`);
  await mkdir(workspace);
  const archive = await git("archive", task.parent, "--", ...files);
  await command(["tar", "-xf", "-"], workspace, archive);
  return files;
}

export async function applyRealBugFix(
  task: RealBugTask,
  checkout: string,
  workspace: string,
  files: string[],
) {
  const patch = await command(
    [
      "git",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--binary",
      task.parent,
      task.fix,
      "--",
      ...files,
    ],
    checkout,
  );
  if (!patch.length)
    throw new Error("Upstream fix has no changes in the source projection");
  await command(["git", "apply", "--binary", "-"], workspace, patch);
}

export const checkoutFor = (root: string, task: RealBugTask) =>
  join(root, task.repository);
