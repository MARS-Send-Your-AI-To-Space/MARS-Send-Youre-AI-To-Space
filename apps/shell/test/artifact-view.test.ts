import { expect, test } from "bun:test";
import {
  context,
  makeFixture,
} from "../../../packages/workspaces/tests/helpers";
import { StreamRenderer } from "../src/gen-ui/StreamRenderer";
import { loadTaskArtifact } from "../src/renderer/artifact-data";
import {
  chatArtifact,
  renderArtifactCard,
  renderArtifactWorkspace,
  renderTaskArtifact,
} from "../src/renderer/artifact-view";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

test("fence IDs come from the same parsed reply, including across Gen UI cards", () => {
  const doc = new MiniDocument();
  const ids: string[] = [];
  const stream = new StreamRenderer(doc, undefined, (fence) => {
    const artifact = chatArtifact(2, fence);
    ids.push(artifact.id);
    return renderArtifactCard(doc, artifact, () => {});
  });
  stream.append("```ts file=before.ts\nconst x = 1;\n```\n\n");
  expect(ids).toEqual([]);
  stream.append(
    '<gen-ui name="invalid">\n{}\n</gen-ui>\n\n~~~md "after.md"\n# Heading\n~~~',
    true,
  );
  expect(new Set(ids).size).toBe(2);
  const root = stream.element as MiniElement;
  expect(
    findAll(root, (el) => el.getAttribute("class") === "artifact-card").map(
      (el) => el.textContent,
    ),
  ).toEqual(["before.tsTypeScript · Open ↗", "after.mdMarkdown · Open ↗"]);
});

test("chat preview formats JSON without changing literals and copies original source", async () => {
  const doc = new MiniDocument();
  const content = String.raw`{"id":9007199254740993,"n":-0,"f":1.00000000000000001,"x":1e400,"x":2,"escaped":"\\\"[,:}]"}`;
  const active = { id: "0:0", title: "result.json", language: "json", content };
  const copied: string[] = [];
  const view = renderArtifactWorkspace(doc, {
    active,
    artifacts: [active],
    mode: "preview",
    onSelect() {},
    onMode() {},
    onClose() {},
    clipboard: {
      async writeText(text) {
        copied.push(text);
        return { ok: true };
      },
    },
  }) as MiniElement;
  expect(
    findAll(view, (el) => el.tagName === "CODE")[0]?.textContent,
  ).toBe(String.raw`{
  "id": 9007199254740993,
  "n": -0,
  "f": 1.00000000000000001,
  "x": 1e400,
  "x": 2,
  "escaped": "\\\"[,:}]"
}`);
  findAll(
    view,
    (el) => el.textContent === "Copy source" && el.tagName === "BUTTON",
  )[0]?.click();
  await Promise.resolve();
  expect(copied).toEqual([content]);
  expect(view.textContent).toContain("Copied");
});

test("a fence inside a Markdown quote preserves the original snippet lines", () => {
  const snippets: string[] = [];
  const doc = new MiniDocument();
  const stream = new StreamRenderer(doc, undefined, (fence) => {
    snippets.push(fence.content);
    return renderArtifactCard(doc, chatArtifact(0, fence), () => {});
  });
  stream.append("> ```ts choice.ts\n> first\n>\n> second\n> ```", true);
  expect(snippets).toEqual(["first\n\nsecond"]);
});

test("fenced snippets remove only the opening fence's indentation", () => {
  const doc = new MiniDocument();
  for (const [source, expected] of [
    [
      "  ```ts\n  first\n    second\n third\n\n\tfourth\n  ```",
      "first\n  second\nthird\n\n  fourth",
    ],
    [">   ```ts\n>   first\n>     second\n>   ```", "first\n  second"],
    [
      "- item\n\n    ```ts\n    first\n      second\n    ```",
      "first\n  second",
    ],
    ["-   ```ts\n    first\n      second\n    ```", "first\n  second"],
    ["- ```py\n  if ok:\n\twork()\n  ```", "if ok:\n  work()"],
    ["- item\n\n   ```py\n\twork()\n   ```", " work()"],
    ["> ```py\n  >\twork()\n> ```", "work()"],
    ["> - ```py\n >  \twork()\n>   ```", "   work()"],
  ] as const) {
    const snippets: string[] = [];
    const stream = new StreamRenderer(doc, undefined, (fence) => {
      snippets.push(fence.content);
      return renderArtifactCard(doc, chatArtifact(0, fence), () => {});
    });
    stream.append(source, true);
    expect(snippets).toEqual([expected]);
  }
});

test("task details preview Markdown and JSON from a real workspace collection", async () => {
  const fixture = await makeFixture({ git: false });
  const { provider, workspace, artifacts } = fixture;
  try {
    for (const [path, text] of [
      ["notes.md", "\uFEFF# Results\n"],
      ["report.json", '\uFEFF{"passed":3}'],
    ] as const) {
      const input = await artifacts.put(
        context,
        new TextEncoder().encode(text),
        "application/octet-stream",
      );
      await provider.write(context, workspace, path, input);
    }
    const current = await provider.inspect(context, workspace.workspace_id);
    const [, ...files] = await provider.collect(context, current);
    const previews = [];
    for (const ref of files) {
      const view = await loadTaskArtifact(
        async ({ artifact }) => ({
          ok: true,
          result: {
            media_type: artifact.media_type,
            data_base64: Buffer.from(
              await artifacts.get(context, artifact),
            ).toString("base64"),
          },
        }),
        "task-test",
        ref,
      );
      expect(view.status).toBe("verified");
      const article = renderTaskArtifact(
        new MiniDocument(),
        view,
      ) as MiniElement;
      const source = findAll(
        article,
        (el) => el.getAttribute("class") === "untrusted-text",
      )[0];
      expect(new TextEncoder().encode(source?.textContent)).toEqual(
        new Uint8Array(await artifacts.get(context, ref)),
      );
      previews.push(
        findAll(
          article,
          (el) => el.tagName === "H1" || el.tagName === "CODE",
        )[0]?.textContent?.trim(),
      );
    }
    expect(previews).toEqual(["Results", '{\n  "passed": 3\n}']);
  } finally {
    await fixture.close();
  }
});

test("verified task JSON retains exact source on parse failure or excessive nesting", () => {
  const doc = new MiniDocument();
  const ref = {
    artifact_id: "data.json",
    sha256: "a".repeat(64),
    byte_length: 1,
    media_type: "application/json; charset=utf-8",
  };
  for (const [content, invalid] of [
    ['{"id":9007199254740993,}', true],
    [`${"[".repeat(70)}0${"]".repeat(70)}`, false],
    ['{"key":1,"key":2}', false],
  ] as const) {
    const view = renderTaskArtifact(doc, {
      ref,
      status: "verified",
      content,
    }) as MiniElement;
    const rendered = findAll(view, (el) => el.tagName === "CODE")[0]
      ?.textContent;
    expect(rendered).toBe(
      content.endsWith("2}") ? '{\n  "key": 1,\n  "key": 2\n}' : content,
    );
    expect(view.textContent.includes("isn’t valid JSON")).toBe(invalid);
    expect(view.textContent).toContain("SHA-256 verified");
  }
});
