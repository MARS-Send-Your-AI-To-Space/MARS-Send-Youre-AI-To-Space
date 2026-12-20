import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GraphBinding, typeScriptCallGraph } from "../src";

function binding(cwd: string): GraphBinding {
  return {
    cwd,
    workspace_id: "private",
    task_id: "one",
    owner_id: "owner",
    project_id: "project",
    revision: "r1",
    approvals: { read: true },
  };
}

test("read denial stops before opening a directory", async () => {
  await expect(
    typeScriptCallGraph({ ...binding("/missing"), approvals: { read: false } }),
  ).rejects.toThrow("Read approval");
});

test.skipIf(process.platform !== "linux")(
  "resolves imported aliases and nested declarations without matching lookalikes",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-call-"));
    try {
      await writeFile(
        join(root, "a.ts"),
        "export function save(): void;\nexport function save() {}\n",
      );
      await writeFile(
        join(root, "b.tsx"),
        [
          'import {save as write} from "./a.js";',
          "export const render = ((() => { write(); write(); return <div/>; }) satisfies () => unknown);",
          "function wrapper() { function nested() { render(); } nested() }",
          "function unrelated(write: () => void) { write(); }",
          "function save() { save(); }",
          "function skip() { [1].map(() => write()); obj.write(); /* write() */ }",
          "wrapper();",
        ].join("\n"),
      );
      const { artifact } = await typeScriptCallGraph(binding(root));
      const byId = new Map(artifact.nodes.map((node) => [node.id, node]));
      expect(
        artifact.edges.map((edge) => [
          byId.get(edge.source)?.label,
          byId.get(edge.target)?.label,
          byId.get(edge.target)?.source_file,
          edge.source_location,
        ]),
      ).toEqual([
        ["render", "save", "a.ts", "2"],
        ["nested", "render", "b.tsx", "3"],
        ["wrapper", "nested", "b.tsx", "3"],
        ["b.tsx", "wrapper", "b.tsx", "7"],
      ]);
      expect(artifact.typescript_files).toBe(2);
      expect(JSON.stringify(artifact)).not.toContain(root);
      expect(JSON.stringify(artifact)).not.toContain("obj.write");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "preserves inventory policy, project isolation and graph limits",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "mars-capped-"));
    const cwd = join(root, "workspace");
    try {
      await mkdir(cwd);
      const hidden = "export function hidden() {}";
      await writeFile(join(root, "outside.ts"), hidden);
      await symlink(join(root, "outside.ts"), join(cwd, "link.ts"));
      await mkdir(join(cwd, "node_modules"));
      await writeFile(join(cwd, "node_modules", "dependency.ts"), hidden);
      await writeFile(join(cwd, "ignored.ts"), hidden);
      await writeFile(join(cwd, ".gitignore"), "ignored.ts\n");
      await writeFile(join(cwd, "generated.ts"), `// @generated\n${hidden}`);
      await writeFile(
        join(cwd, "index.ts"),
        [
          'import {hidden} from "../outside";',
          "export function entry(){ hidden() }",
          ...Array.from(
            { length: 200 },
            (_, i) => `export function f${i}() {entry()}`,
          ),
        ].join("\n"),
      );
      const { artifact } = await typeScriptCallGraph(binding(cwd));
      expect(artifact.complete).toBe(false);
      expect(artifact.typescript_files).toBe(1);
      expect(artifact.nodes).toHaveLength(180);
      expect(artifact.edges).toHaveLength(179);
      expect(JSON.stringify(artifact)).not.toContain("hidden");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
