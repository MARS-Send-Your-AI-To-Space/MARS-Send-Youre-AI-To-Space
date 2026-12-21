import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIde } from "../src/main/ide";
import { createIdeController } from "../src/renderer/ide-controller";
import type { IdeResult } from "../src/shared/ide";
import { findAll, MiniDocument } from "./mini-dom";

const cleanup = new Set<() => void | Promise<void>>();
afterEach(async () => {
  for (const close of [...cleanup].reverse()) await close();
  cleanup.clear();
});

async function project() {
  const root = await mkdtemp(join(tmpdir(), "mars-ide-recovery-"));
  cleanup.add(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "notes.txt");
  await writeFile(file, "original\r\n");
  return { root, file };
}

async function open(root: string, profile: Map<string, string>) {
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async () => false,
    copy() {},
  });
  const doc = new MiniDocument();
  const pending: Promise<IdeResult>[] = [];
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
      getItem: (key) => profile.get(key) ?? null,
      setItem: (key, value) => profile.set(key, value),
      removeItem: (key) => profile.delete(key),
    },
  );
  const close = () => {
    cleanup.delete(close);
    controller.dispose();
    ide.dispose();
  };
  cleanup.add(close);
  doc.root.append(controller.element);
  await controller.load();
  function get(key: string) {
    const element = findAll(
      doc.root,
      (el) => el.getAttribute("data-focus-key") === `ide-${key}`,
    )[0];
    if (!element) throw Error(`Missing ${key}`);
    return element;
  }
  async function click(key: string) {
    get(key).click();
    await Promise.all(pending.splice(0));
  }
  function edit(text: string) {
    const input = get("editor");
    input.value = text;
    input.dispatch("input");
  }
  return { doc, get, click, edit, close };
}

test("a save committed before the renderer cleared its draft is clean on restart", async () => {
  const { root, file } = await project();
  const other = join(root, "other.txt");
  await writeFile(other, "original\n");
  const profile = new Map<string, string>();
  const first = await open(root, profile);
  await first.click("file-notes.txt");
  await first.click("control");
  first.edit("updated\n");
  await first.click("file-other.txt");
  first.edit("still unsaved\n");
  await first.click("tab-notes.txt");
  const beforeAcknowledgement = new Map(profile);
  await first.click("save");
  expect(await readFile(file, "utf8")).toBe("updated\r\n");
  first.close();

  const next = await open(root, beforeAcknowledgement);
  expect(next.get("editor").value).toBe("updated\n");
  expect(next.doc.root.textContent).not.toContain("changed on disk");
  expect(next.get("tab-notes.txt").textContent).not.toContain("●");
  expect(next.doc.root.textContent).toContain("Recovered unsaved edits");
  await next.click("control");
  next.edit("final\n");
  await next.click("save");
  expect(await readFile(file, "utf8")).toBe("final\r\n");
  await next.click("tab-other.txt");
  expect(next.get("editor").value).toBe("still unsaved\n");
  expect(await readFile(other, "utf8")).toBe("original\n");
  await next.click("save");
  expect(await readFile(other, "utf8")).toBe("still unsaved\n");
  expect(beforeAcknowledgement.size).toBe(0);
});

test("a recovered draft stays project-scoped and cannot overwrite a different disk revision", async () => {
  const { root, file } = await project();
  const other = await project();
  const profile = new Map<string, string>();
  const first = await open(root, profile);
  await first.click("file-notes.txt");
  await first.click("control");
  first.edit("updated\n");
  first.close();

  const unrelated = await open(other.root, profile);
  await unrelated.click("file-notes.txt");
  expect(unrelated.get("editor").value).toBe("original\n");
  unrelated.close();

  // Same visible text as the draft but LF rather than the original CRLF.
  await writeFile(file, "updated\n");
  const next = await open(root, profile);
  expect(next.doc.root.textContent).toContain("changed on disk");
  expect(next.get("editor").value).toBe("updated\n");
  await next.click("control");
  next.edit("more edits\n");
  await next.click("save");
  expect(next.doc.root.textContent).toContain("changed on disk");
  expect(await readFile(file, "utf8")).toBe("updated\n");
  next.close();

  const reopened = await open(root, profile);
  expect(reopened.get("editor").value).toBe("more edits\n");
  await reopened.click("close-notes.txt");
  await reopened.click("discard");
  expect(profile.size).toBe(0);
});
