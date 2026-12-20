import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { planChanges } from "@mars/contracts";
import { hasPrivateStateAccess } from "@mars/contracts/private-state";
import {
  createInMemoryArtifactStore,
  createLocalWorkspaceProvider,
  DEFAULT_WORKSPACE_LIMITS,
  IntegrityError,
  snapshotTree,
  WorkspacePolicyError,
} from "../src";
import {
  isAbsoluteHostPath,
  isSupportedWorkspacePath,
  relativeWorkspacePath,
  workspacePathKey,
  workspacePathsOverlap,
} from "../src/paths";
import { materializeSnapshot } from "../src/tree";
import { context, createStubRunner } from "./helpers";

test("Windows host paths require a local drive and an unambiguous root", () => {
  for (const path of ["C:\\", "d:/work tree", "E:\\Zoë (dev)\\src"]) {
    expect(isAbsoluteHostPath(path, "win32")).toBe(true);
    expect(isAbsoluteHostPath(path, "linux")).toBe(false);
  }
  for (const path of [
    "C:",
    "d:src",
    "\\src",
    "/src",
    "\\\\server\\share",
    "\\\\?\\C:\\src",
    "C:/src/D:/file",
  ]) {
    expect(isAbsoluteHostPath(path, "win32")).toBe(false);
  }
  expect(isAbsoluteHostPath("/src", "linux")).toBe(true);
});

test("workspace paths reject ambiguous Windows names without reinterpreting POSIX filenames", () => {
  for (const path of [
    "dir/D:readme",
    "src/file:stream",
    "src/NUL.log",
    "aux .txt",
    "COM¹",
    "dir/Lpt2.ts",
    "a./b",
    "a /b",
    "file?",
    "CONIN$",
  ]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(false);
    expect(isSupportedWorkspacePath(path, "linux")).toBe(true);
  }
  for (const path of ["src/auxiliary.ts", "COM10", "dir/a b", "résumé.md"]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(true);
  }
  for (const path of ["D:readme", "C:/src", "src\\file", "a/../b"]) {
    expect(isSupportedWorkspacePath(path, "win32")).toBe(false);
    expect(isSupportedWorkspacePath(path, "linux")).toBe(false);
  }
});

test("native search paths become repository paths only on their own drive", () => {
  expect(
    relativeWorkspacePath("C:\\Repo", "c:/repo/src\\file.ts", "win32"),
  ).toBe("src/file.ts");
  expect(
    relativeWorkspacePath("C:\\Repo", "D:\\repo\\file", "win32"),
  ).toBeNull();
  expect(
    relativeWorkspacePath("C:\\Repo", "C:\\Repo2\\file", "win32"),
  ).toBeNull();
  expect(relativeWorkspacePath("/repo", "/repo/src\\file", "linux")).toBeNull();
  expect(relativeWorkspacePath("/repo", "/repo/..test/file", "linux")).toBe(
    "..test/file",
  );
});

test("host comparison keys fold Windows case but not POSIX case", () => {
  for (const [left, right] of [
    ["İ", "i\u0307"],
    ["ß", "ss"],
    ["\u{10400}", "\u{10428}"],
  ] as const) {
    expect(workspacePathKey(left, "win32")).not.toBe(
      workspacePathKey(right, "win32"),
    );
  }
  expect(workspacePathKey("ΟΣ", "win32")).toBe(workspacePathKey("οσ", "win32"));
  expect(workspacePathsOverlap("Tests", "tests/one.ts", "win32")).toBe(true);
  expect(workspacePathsOverlap("tests/one.ts", "Tests", "win32")).toBe(true);
  expect(workspacePathsOverlap("Tests", "tests/one.ts", "linux")).toBe(false);
  expect(workspacePathsOverlap("Tests", "tests2/one.ts", "win32")).toBe(false);
  expect(workspacePathKey("Src/Foo", "win32")).toBe(
    workspacePathKey("src/foo", "win32"),
  );
  expect(workspacePathKey("Src/Foo", "linux")).not.toBe(
    workspacePathKey("src/foo", "linux"),
  );
});

test.skipIf(process.platform === "win32")(
  "snapshots apply the same drive-prefix policy as workspace reads",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-paths-"));
    try {
      await writeFile(join(root, "D:readme"), "test");
      const limits = DEFAULT_WORKSPACE_LIMITS;
      await expect(snapshotTree(root, { limits })).rejects.toBeInstanceOf(
        WorkspacePolicyError,
      );
      const tree = await snapshotTree(root, {
        limits,
        tolerateUnsupportedNames: true,
        skipped: [],
      });
      expect(tree.files).toEqual([]);
      expect(tree.skipped).toEqual([
        { path: "D:readme", reason: "unsupported-name" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("staging refuses file and directory aliases on the destination filesystem", async () => {
  const base = await mkdtemp(join(tmpdir(), "mars-staging-"));
  try {
    const source = join(base, "source");
    await mkdir(source);
    await writeFile(join(source, "Foo.ts"), "first");
    await writeFile(join(source, "other.ts"), "second");
    const snapshot = await snapshotTree(source, {
      limits: DEFAULT_WORKSPACE_LIMITS,
    });
    const alias = existsSync(join(source, "foo.ts")) ? "foo.ts" : "Foo.ts";
    const files = join(base, "files");
    await expect(
      materializeSnapshot(files, {
        ...snapshot,
        files: snapshot.files.map((file) =>
          file.path === "other.ts" ? { ...file, path: alias } : file,
        ),
      }),
    ).rejects.toBeInstanceOf(IntegrityError);
    expect(await readFile(join(files, "Foo.ts"), "utf8")).toBe("first");
    await expect(
      materializeSnapshot(join(base, "dirs"), {
        ...snapshot,
        directories: ["Foo.ts", alias],
        files: [],
      }),
    ).rejects.toBeInstanceOf(IntegrityError);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("combined changes stage new parents without merging directory aliases", async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "mars-combine-"));
  const sourceRoot = join(base, "source");
  try {
    await mkdir(join(sourceRoot, "src"), { recursive: true });
    const provider = await createLocalWorkspaceProvider({
      sourceRoot,
      rootDir: join(base, "state"),
      artifacts: createInMemoryArtifactStore(),
    });
    try {
      const baseline = await snapshotTree(sourceRoot, {
        limits: DEFAULT_WORKSPACE_LIMITS,
      });
      const prepare = (task: string, path: string) =>
        provider.prepare(context, task, {
          baseline_sha256: baseline.digest,
          files: planChanges([
            { path, kind: "added", start: 0, end: 0, before: "", after: "ok" },
          ]).files,
        });
      const combined = await prepare("nested", "src/new/lib/item.ts");
      const tree = await provider.workspacePath(context, combined);
      expect(await readFile(join(tree, "src/new/lib/item.ts"), "utf8")).toBe(
        "ok",
      );
      const alias = prepare("alias", "SRC/item.ts");
      if (existsSync(join(tree, "SRC"))) {
        await expect(alias).rejects.toBeInstanceOf(IntegrityError);
      } else {
        const other = await provider.workspacePath(context, await alias);
        expect(await readFile(join(other, "SRC/item.ts"), "utf8")).toBe("ok");
        expect(existsSync(join(other, "src/item.ts"))).toBe(false);
      }
    } finally {
      await provider.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);

test("patch proofs use workspace staging, independent of system temp and parent Git repositories", async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "mars-export-"));
  const sourceRoot = join(base, "source");
  const rootDir = join(base, `state${delimiter}dir`);
  const tempKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[tempKey];
  try {
    execFileSync("git", ["init", "--quiet", base]);
    await mkdir(join(sourceRoot, "Docs"), { recursive: true });
    if (!existsSync(join(sourceRoot, "docs")))
      await mkdir(join(sourceRoot, "docs"));
    await writeFile(join(sourceRoot, "file.txt"), "original\n");
    const provider = await createLocalWorkspaceProvider({
      sourceRoot,
      rootDir,
      artifacts: createInMemoryArtifactStore(),
    });
    try {
      const workspace = await provider.prepare(context, "task-export");
      await provider.remove(context, workspace, "file.txt");
      const current = await provider.inspect(context, workspace.workspace_id);
      process.env[tempKey] = sourceRoot;
      const exported = await provider.exportPatch(context, current, {
        compareSourceBaseline: true,
      });
      expect(exported.source_baseline).toBe("matches");
      expect(exported.round_trip).toEqual({ status: "passed", reason: null });
      expect(await readdir(join(rootDir, "staging"))).toEqual([]);
      expect(await readFile(join(sourceRoot, "file.txt"), "utf8")).toBe(
        "original\n",
      );
    } finally {
      if (previous === undefined) delete process.env[tempKey];
      else process.env[tempKey] = previous;
      await provider.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);

test("checkpoint diffs and restores respect the filesystem's case sensitivity", async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "mars-case-"));
  try {
    const sourceRoot = join(base, "source");
    await mkdir(sourceRoot);
    await writeFile(join(sourceRoot, "Foo.ts"), "first");
    const distinct = !existsSync(join(sourceRoot, "foo.ts"));
    if (distinct) await writeFile(join(sourceRoot, "foo.ts"), "second");
    const provider = await createLocalWorkspaceProvider({
      sourceRoot,
      rootDir: join(base, "state"),
      artifacts: createInMemoryArtifactStore(),
    });
    try {
      const workspace = await provider.prepare(context, "task-case");
      const checkpoint = await provider.checkpoint(context, workspace);
      await provider.remove(context, workspace, "foo.ts");
      const diff = await provider.diff(context, workspace, {
        base: checkpoint,
      });
      expect(diff.files.map((file) => file.path)).toEqual([
        distinct ? "foo.ts" : "Foo.ts",
      ]);
      const current = await provider.inspect(context, workspace.workspace_id);
      const restored = await provider.restore(
        context,
        checkpoint,
        current.revision,
      );
      const tree = await provider.workspacePath(context, restored);
      expect(await readFile(join(tree, "Foo.ts"), "utf8")).toBe("first");
      expect(await readFile(join(tree, "foo.ts"), "utf8")).toBe(
        distinct ? "second" : "first",
      );
    } finally {
      await provider.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "win32")(
  "Windows provider accepts the native temp path but not junctions",
  async () => {
    const base = await mkdtemp(join(tmpdir(), "mars-path-"));
    const sourceRoot = join(base, "source");
    const rootDir = join(base, "state");
    const options = {
      sourceRoot,
      rootDir,
      artifacts: createInMemoryArtifactStore(),
    };
    try {
      await mkdir(sourceRoot);
      const provider = await createLocalWorkspaceProvider(options);
      await provider.close();
      const link = join(base, "alias");
      await symlink(rootDir, link, "junction");
      for (const path of [link, join(link, "nested")]) {
        await expect(
          createLocalWorkspaceProvider({ ...options, rootDir: path }),
        ).rejects.toBeInstanceOf(WorkspacePolicyError);
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
  30000,
);

test("workspace operations refuse drive, UNC, device and traversal paths", async () => {
  const base = await mkdtemp(join(tmpdir(), "mars-paths-"));
  const sourceRoot = join(base, "source");
  const artifacts = createInMemoryArtifactStore();
  try {
    await mkdir(sourceRoot);
    const provider = await createLocalWorkspaceProvider({
      sourceRoot,
      rootDir: join(base, "state"),
      artifacts,
    });
    try {
      const workspace = await provider.prepare(context, "task-paths");
      const file = await artifacts.put(
        context,
        new Uint8Array([1]),
        "text/plain",
      );
      for (const path of [
        "C:/src",
        "D:readme",
        "\\src",
        "\\\\server\\share\\file",
        "\\\\?\\C:\\src",
        "src\\..\\file",
        "src/../file",
        ...(process.platform === "win32"
          ? ["dir/D:readme", "src/file:stream", "src/NUL.log", "src/file."]
          : []),
      ]) {
        await expect(
          provider.read(context, workspace, path),
        ).rejects.toBeInstanceOf(WorkspacePolicyError);
        await expect(
          provider.write(context, workspace, path, file),
        ).rejects.toBeInstanceOf(WorkspacePolicyError);
        await expect(
          provider.search(context, workspace, { path, pattern: "needle" }),
        ).rejects.toBeInstanceOf(WorkspacePolicyError);
      }
    } finally {
      await provider.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);

test("private provider roots support nested search and reject public Windows ACLs", async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), "mars workspace-"));
  const sourceRoot = join(base, "source");
  const rootDir = join(base, "state");
  const options = {
    rootDir,
    sourceRoot,
    artifacts: createInMemoryArtifactStore(),
    sandbox: createStubRunner(async ({ workspaceDir }) => {
      expect(
        await hasPrivateStateAccess(workspaceDir, await stat(workspaceDir)),
      ).toBe(true);
      if (process.platform === "win32") {
        const overlay = join(workspaceDir, "protected.ts");
        expect(await hasPrivateStateAccess(overlay, await stat(overlay))).toBe(
          true,
        );
      }
      expect(existsSync(join(workspaceDir, "src", "one.ts"))).toBe(
        process.platform !== "win32",
      );
      return { exitCode: 0 };
    }),
  };
  try {
    await mkdir(join(sourceRoot, "src"), { recursive: true });
    await writeFile(join(sourceRoot, "src", "one.ts"), "needle\n");
    const provider = await createLocalWorkspaceProvider(options);
    try {
      expect(await hasPrivateStateAccess(rootDir, await stat(rootDir))).toBe(
        true,
      );
      const workspace = await provider.prepare(context, "task-nested");
      const scopes = [undefined, "src", "src/one.ts"];
      if (
        process.platform === "win32" &&
        existsSync(join(sourceRoot, "SRC", "ONE.TS"))
      ) {
        scopes.push("SRC", "SRC/ONE.TS");
      }
      for (const path of scopes) {
        const result = await provider.search(context, workspace, {
          ...(path ? { path } : {}),
          pattern: "needle",
        });
        expect(result.matches.map((match) => match.path)).toEqual([
          "src/one.ts",
        ]);
      }
      const check = await provider.runCheck(context, workspace, {
        argv: ["test"],
        timeoutMs: 1000,
        exclude: ["SRC/"],
        overlay: [
          { path: "protected.ts", data: new TextEncoder().encode("check") },
        ],
      });
      expect(check.exit_code).toBe(0);
    } finally {
      await provider.close();
    }
    if (process.platform === "win32") {
      execFileSync("icacls.exe", [rootDir, "/grant", "*S-1-1-0:(R)"]);
      await expect(createLocalWorkspaceProvider(options)).rejects.toThrow(
        /private Windows ACL/,
      );
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 30000);
