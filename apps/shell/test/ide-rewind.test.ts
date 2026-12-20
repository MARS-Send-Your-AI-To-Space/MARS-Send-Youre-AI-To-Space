import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIde } from "../src/main/ide";
import { createIdeController } from "../src/renderer/ide-controller";
import { IDE_MAX_OUTPUT_BYTES, type IdeResult } from "../src/shared/ide";
import { findAll, MiniDocument } from "./mini-dom";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(original = "original\n") {
  const root = await mkdtemp(join(tmpdir(), "mars-rewind-"));
  const file = join(root, "one.txt");
  const other = join(root, "two.txt");
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async () => false,
    copy() {},
  });
  const doc = new MiniDocument();
  const pending: Promise<IdeResult>[] = [];
  const drafts = new Map<string, string>();
  const controller = createIdeController(
    doc,
    {
      call(request) {
        const result = ide.call(request);
        pending.push(result);
        return result;
      },
    },
    {
      getItem: (key) => drafts.get(key) ?? null,
      setItem: (key, value) => drafts.set(key, value),
      removeItem: (key) => drafts.delete(key),
    },
  );
  cleanups.push(async () => {
    controller.dispose();
    ide.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const find = (key: string) =>
    findAll(
      doc.root,
      (el) => el.getAttribute("data-focus-key") === `ide-${key}`,
    )[0];
  const get = (key: string) => {
    const element = find(key);
    if (!element) throw Error(`Missing editor control: ${key}`);
    return element;
  };
  const click = async (key: string) => {
    get(key).click();
    await Promise.all(pending.splice(0));
  };
  const edit = (text: string) => {
    const input = get("editor");
    input.value = text;
    input.dispatch("input");
  };
  doc.root.append(controller.element);
  await writeFile(file, original);
  await writeFile(other, "second\n");
  await controller.load();
  await click("file-one.txt");
  return { file, other, controller, doc, click, edit, find, get, drafts };
}

test("refresh checkpoints open files; preview, cancel and restore affect only the selected tab", async () => {
  const original = "\uFEFFfirst\r\nsecond\nthird\rlast";
  const f = await fixture(original);
  await f.click("file-two.txt");
  await chmod(f.file, 0o750);
  await writeFile(f.file, "agent edit\n");
  await writeFile(f.other, "other edit\n");
  await f.controller.load();
  await f.click("tab-one.txt");
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain("-agent edit");
  expect(f.doc.root.textContent).toContain("+⟨BOM⟩first⟨CRLF⟩");
  expect(f.doc.root.textContent).toContain("No newline at end of file");
  expect(f.get("restore-file").getAttribute("disabled")).toBe("");
  await f.click("control");
  const cancelled = f.get("restore-file");
  await f.click("back-editor");
  cancelled.click();
  expect(await readFile(f.file, "utf8")).toBe("agent edit\n");
  await f.click("preview-rewind");
  await f.click("restore-file");
  expect(await readFile(f.file, "utf8")).toBe(original);
  expect((await lstat(f.file)).mode & 0o777).toBe(0o750);
  expect(f.get("editor").value).toBe("\uFEFFfirst\nsecond\nthird\nlast");
  expect(await readFile(f.other, "utf8")).toBe("other edit\n");
  await f.click("tab-two.txt");
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain("+second");
  await f.click("tab-one.txt");
  await f.click("preview-rewind");
  await f.click("restore-file");
  expect(await readFile(f.file, "utf8")).toBe("agent edit\n");
  expect(f.drafts.size).toBe(0);
});

test("editor saves checkpoint even empty files, without persisting snapshots or overwriting drafts", async () => {
  const f = await fixture("");
  await f.click("control");
  f.edit("first edit");
  await f.click("save");
  await f.click("preview-rewind");
  await f.click("restore-file");
  expect(await readFile(f.file, "utf8")).toBe("");
  f.edit("unsaved");
  await f.click("preview-rewind");
  expect(f.find("restore-file")).toBeUndefined();
  expect(f.get("editor").value).toBe("unsaved");
  expect([...f.drafts.values()].join("")).not.toContain("first edit");
  await f.click("close-one.txt");
  await f.click("discard");
  await f.click("file-one.txt");
  expect(f.find("preview-rewind")).toBeUndefined();
});

test("disk changes both before and after preview block rewind", async () => {
  const f = await fixture();
  await f.click("control");
  f.edit("agent");
  await f.click("save");
  await writeFile(f.file, "newer");
  await f.click("preview-rewind");
  expect(f.find("restore-file")).toBeUndefined();
  expect(f.doc.root.textContent).toContain("changed on disk");
  await writeFile(f.file, "agent");
  await f.click("preview-rewind");
  await writeFile(f.file, "edited after preview");
  await f.click("restore-file");
  expect(f.doc.root.textContent).toContain("changed on disk");
  expect(await readFile(f.file, "utf8")).toBe("edited after preview");
});

test("a refresh invalidates the preview even if the file hash is unchanged", async () => {
  const f = await fixture();
  await f.click("control");
  f.edit("agent");
  await f.click("save");
  await f.click("preview-rewind");
  const previous = f.get("restore-file");
  await f.controller.load();
  expect(f.find("restore-file")).toBeUndefined();
  await f.click("preview-rewind");
  previous.click();
  expect(f.get("restore-file").getAttribute("disabled")).toBeNull();
  expect(await readFile(f.file, "utf8")).toBe("agent");
});

test("a symlink swapped in after preview is refused even with matching content", async () => {
  const f = await fixture();
  await f.click("control");
  f.edit("second\n");
  await f.click("save");
  await f.click("preview-rewind");
  await rm(f.file);
  await symlink(f.other, f.file);
  await f.click("restore-file");
  expect((await lstat(f.file)).isSymbolicLink()).toBe(true);
  expect(await readFile(f.other, "utf8")).toBe("second\n");
  expect(f.doc.root.textContent).toContain("non-linked");
});

test("a small change in a large CR-only file previews by logical line", async () => {
  const prefix = "row\r".repeat(19_500);
  const f = await fixture(`${prefix}old\r`);
  await writeFile(f.file, `${prefix}new\r`);
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain("-new\n+old\n");
  await f.click("control");
  await f.click("restore-file");
  expect(await readFile(f.file, "utf8")).toBe(`${prefix}old\r`);
});

test("unchanged CRLF endings do not consume the diff budget, but conversions stay visible", async () => {
  const f = await fixture("tail\r\n");
  const lines = `${"x".repeat(120)}\r\n`.repeat(1000);
  await writeFile(f.file, `${lines}tail\r\n`);
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.get("restore-file")).toBeDefined();
  expect(f.doc.root.textContent).not.toContain("⟨CRLF⟩");
  await f.click("control");
  await f.click("restore-file");
  expect(await readFile(f.file, "utf8")).toBe("tail\r\n");
  await writeFile(f.file, "tail\n");
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain("-tail\n+tail⟨CRLF⟩");
});

test("a newline added or removed by rewind identifies its format", async () => {
  const f = await fixture("tail\r\n");
  await writeFile(f.file, "tail");
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain(
    "--- Current file\n+++ Checkpoint\tCRLF\n",
  );
  await f.click("back-editor");
  await writeFile(f.file, "tail\r");
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain(
    "--- Current file\tCR\n+++ Checkpoint\n",
  );
});

test("an oversized reverse diff never offers a partial restore", async () => {
  const f = await fixture("a".repeat(IDE_MAX_OUTPUT_BYTES));
  await writeFile(f.file, "small");
  await f.controller.load();
  await f.click("preview-rewind");
  expect(f.doc.root.textContent).toContain("too large to preview");
  expect(f.find("restore-file")).toBeUndefined();
});
