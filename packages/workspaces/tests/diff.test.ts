import { expect, test } from "bun:test";
import { planChanges, type WorkspaceChange } from "@mars/contracts";
import { sha256 } from "@mars/contracts/canonical";
import { applyChanges, createWorkspaceDiff } from "../src/diff";
import type { TreeFile } from "../src/tree";

const file = (
  path: string,
  bytes: number[],
  mode: 420 | 493 = 420,
): TreeFile => {
  const data = Uint8Array.from(bytes);
  return { path, mode, size: data.byteLength, sha256: sha256(data), data };
};

test("binary patches record both content hashes so different bytes never render the same patch", () => {
  const base = [file("image.png", [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])];
  const versionA = [file("image.png", [0x89, 0x50, 0x4e, 0x47, 0, 9, 9, 9])];
  const versionB = [file("image.png", [0x89, 0x50, 0x4e, 0x47, 0, 8, 8, 8])];
  const a = createWorkspaceDiff(base, versionA).files[0];
  const b = createWorkspaceDiff(base, versionB).files[0];
  expect(a?.status).toBe("modified");
  expect(a?.patch).toContain("Binary files a/image.png and b/image.png differ");
  expect(a?.patch).toContain(
    `index ${base[0]?.sha256}..${versionA[0]?.sha256}\n`,
  );
  expect(a?.patch).not.toBe(b?.patch);
  const added = createWorkspaceDiff([], versionA).files[0];
  const addedB = createWorkspaceDiff([], versionB).files[0];
  expect(added?.patch).toContain(
    `index ${"0".repeat(64)}..${versionA[0]?.sha256}\n`,
  );
  expect(added?.patch).not.toBe(addedB?.patch);
  const deleted = createWorkspaceDiff(base, []).files[0];
  expect(deleted?.patch).toContain(
    `index ${base[0]?.sha256}..${"0".repeat(64)}\n`,
  );
  expect(createWorkspaceDiff(base, base).files).toEqual([]);
});

const BOM = [0xef, 0xbb, 0xbf];
const text = (value: string) => [...new TextEncoder().encode(value)];

function changes(before: string | null, after: string | null, path = "a.ts") {
  const result: WorkspaceChange[] = [];
  const files = (value: string | null) =>
    value === null ? [] : [file(path, text(value))];
  createWorkspaceDiff(files(before), files(after), result);
  return result;
}

test("pick separate edits inside a single diff hunk in baseline order, preserving exact lines", () => {
  const base = "\uFEFFa\r\nb\r\nc\r\nd";
  const left = changes(base, "\uFEFFA\r\nb\r\nc\r\nD");
  const right = changes(base, "\uFEFFa\r\nb\r\nC\r\nd");
  expect(left).toHaveLength(2);
  const plan = planChanges([...right, ...left.slice(0, 1), ...right]);
  expect(plan.conflicts.size).toBe(0);
  expect(applyChanges(base, plan.files.get("a.ts") ?? [])).toBe(
    "\uFEFFA\r\nb\r\nC\r\nd",
  );
  expect(applyChanges(base, left)).toBe("\uFEFFA\r\nb\r\nc\r\nD");
});

test("separate local edits in large files don't inherit the whole-file patch's overlap", () => {
  const base = Array.from({ length: 2000 }, (_, i) => `row ${i}\n`).join("");
  const left = changes(
    base,
    base.replace("row 1\n", "left\n").replace("row 1900\n", "skip\n"),
  );
  const right = changes(base, base.replace("row 1800\n", "right\n"));
  expect(left).toHaveLength(2);
  const plan = planChanges([...right, ...left.slice(0, 1)]);
  expect(plan.conflicts.size).toBe(0);
  expect(applyChanges(base, plan.files.get("a.ts") ?? [])).toBe(
    base.replace("row 1\n", "left\n").replace("row 1800\n", "right\n"),
  );
});

test("a large CSV rewrite stays bounded and preserves independently selectable blocks", () => {
  const rows = (label: string) =>
    Array.from({ length: 45_000 }, (_, i) => `${i},${label}\n`).join("");
  const before = rows("old");
  const after = rows("new");
  const rewritten = changes(before, after);
  expect(rewritten).toHaveLength(1);
  expect(applyChanges(before, rewritten)).toBe(after);

  const separator = "same\r\nsame\r\n";
  const base = `${before}${separator}last`;
  const target = `header\n${after}${separator}changed`;
  const separated = changes(base, target);
  expect(separated).toHaveLength(2);
  expect(applyChanges(base, separated.slice(1))).toBe(
    `${before}${separator}changed`,
  );
  expect(applyChanges(base, separated)).toBe(target);
});

test("a copied line in a dense rewrite does not absorb unchanged rows into its edit", () => {
  const rows = (label: string) =>
    Array.from({ length: 1500 }, (_, i) => `${label} ${i}\n`).join("");
  const middle = rows("keep");
  const before = `repeat\n${rows("old")}${middle}repeat\n`;
  const after = `${rows("new")}${middle}repeat\nrepeat\n`;
  const rewritten = changes(before, after);
  const independent = changes(before, before.replace("keep 12\n", "updated\n"));
  const plan = planChanges([...rewritten, ...independent]);
  expect(plan.conflicts.size).toBe(0);
  expect(applyChanges(before, plan.files.get("a.ts") ?? [])).toBe(
    after.replace("keep 12\n", "updated\n"),
  );
});

test("repeated lines in a removed block do not consume the unchanged suffix", () => {
  const body = "}\n".repeat(400);
  const suffix = `keep\n${body}`;
  const before = body + suffix;
  const after = `replacement\n${suffix}`;
  const rewritten = changes(before, after);
  expect(rewritten).toHaveLength(1);
  expect(rewritten[0]?.end).toBe(400);
  expect(applyChanges(before, rewritten)).toBe(after);
});

test("an insertion before a replaced line doesn't consume that line", () => {
  const base = "first\nlast\n";
  const insert = changes(base, "first\ninserted\nlast\n");
  const replace = changes(base, "first\nupdated\n");
  for (const edits of [
    [...insert, ...replace],
    [...replace, ...insert],
  ]) {
    const plan = planChanges(edits);
    expect(plan.conflicts.size).toBe(0);
    expect(applyChanges(base, plan.files.get("a.ts") ?? [])).toBe(
      "first\ninserted\nupdated\n",
    );
  }
});

test("overlaps, competing insertions, deletes and conflicting creations block a combination", () => {
  const base = "a\nb\n";
  for (const [a, b] of [
    [changes(base, "one\nb\n"), changes(base, "two\nb\n")],
    [changes(base, "x\n" + base), changes(base, "y\n" + base)],
    [changes(base, null), changes(base, "a\n")],
    [changes(base, "a\nb"), changes(base, base + "more\n")],
    [changes(null, "one"), changes(null, "two")],
  ] as const) {
    expect([...planChanges([...a, ...b]).conflicts]).toEqual(["a.ts"]);
    expect(planChanges([...a, ...a]).conflicts.size).toBe(0);
  }
  expect(
    planChanges([...changes(null, "x"), ...changes(null, "y", "a.ts/b")])
      .conflicts.size,
  ).toBe(2);
});

test("mode changes are independent of content, binary bytes cannot be selected", () => {
  const edits: WorkspaceChange[] = [];
  createWorkspaceDiff(
    [file("a.ts", text("a"))],
    [file("a.ts", text("a"), 493), file("bin", [0, 255])],
    edits,
  );
  const plan = planChanges([...edits, ...changes("a", "b")]);
  expect([...plan.conflicts]).toEqual(["bin"]);
  expect(plan.files.get("a.ts")?.[0]?.executable).toBe(true);
  expect(applyChanges("a", plan.files.get("a.ts") ?? [])).toBe("b");
});

async function gitApplyRoundTrip(
  before: number[],
  after: number[],
): Promise<Uint8Array> {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "mars-diff-"));
  try {
    await writeFile(join(dir, "a.ts"), Uint8Array.from(before));
    const patch = createWorkspaceDiff(
      [file("a.ts", before)],
      [file("a.ts", after)],
    )
      .files.map((entry) => entry.patch)
      .join("");
    await writeFile(join(dir, "change.patch"), patch);
    for (const args of [["--check"], []]) {
      const proc = Bun.spawnSync(["git", "apply", ...args, "change.patch"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.stderr.toString()).toBe("");
      expect(proc.exitCode).toBe(0);
    }
    return new Uint8Array(await readFile(join(dir, "a.ts")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a BOM-only edit renders a hunk that git applies to the exact bytes", async () => {
  const plain = text("export const x = 1;\n");
  const withBom = [...BOM, ...plain];
  const added = createWorkspaceDiff(
    [file("a.ts", plain)],
    [file("a.ts", withBom)],
  ).files[0];
  expect(added?.patch).toContain("@@ -1,1 +1,1 @@\n");
  expect(added?.patch).toContain("+\uFEFFexport const x = 1;\n");
  expect([...(await gitApplyRoundTrip(plain, withBom))]).toEqual(withBom);
  expect([...(await gitApplyRoundTrip(withBom, plain))]).toEqual(plain);
});

test("CRLF and missing final newline survive a git apply round trip byte for byte", async () => {
  const before = [...BOM, ...text("a\r\nb\r\nc")];
  const after = [...BOM, ...text("a\r\nB\r\nc\n")];
  expect([...(await gitApplyRoundTrip(before, after))]).toEqual(after);
});

test("NUL bytes beyond the first 8000 bytes are still detected as binary", () => {
  const before = new Array<number>(9000).fill(0x61);
  const after = [...before];
  after[8500] = 0x00;
  const entry = createWorkspaceDiff(
    [file("payload.bin", before)],
    [file("payload.bin", after)],
  ).files[0];
  expect(entry?.patch).toContain(
    "Binary files a/payload.bin and b/payload.bin differ",
  );
  expect(entry?.patch.includes("\0")).toBe(false);
});
