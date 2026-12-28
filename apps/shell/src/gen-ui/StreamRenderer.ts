import { TreeFragment } from "@lezer/common";
import { parser } from "@lezer/markdown";
import { h, type ShellDocument, type ShellElement } from "../renderer/dom";
import { type CardControls, renderComponent } from "./components";
import { type ChatNode, chatParser, messageParts, readCard } from "./parser";
import { redactChatText } from "./redaction";

const blockTags: Record<string, string> = {
  Paragraph: "p",
  Blockquote: "blockquote",
  OrderedList: "ol",
  BulletList: "ul",
  ListItem: "li",
  StrongEmphasis: "strong",
  Emphasis: "em",
  InlineCode: "code",
};
export type Fence = {
  offset: number;
  info: string;
  content: string;
};
type RenderFence = (fence: Fence) => ShellElement;

function lineStart(text: string, offset: number): number {
  return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

function columnAt(text: string, offset: number): number {
  let column = 0;
  for (let i = lineStart(text, offset); i < offset; i++)
    column += text[i] === "\t" ? 4 - (column % 4) : 1;
  return column;
}

function containerIndent(text: string, node: ChatNode, offset: number): number {
  let base = 0;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === "Blockquote") {
      const quote = text.lastIndexOf(">", offset - 1);
      const after = quote + (/[ \t]/.test(text[quote + 1] ?? "") ? 2 : 1);
      base += columnAt(text, after);
      break;
    }
    if (parent.name !== "ListItem") continue;
    const mark = parent.getChild("ListMark");
    if (!mark) continue;
    const end =
      mark.to + (/^[ \t]*/.exec(text.slice(mark.to))?.[0].length ?? 0);
    const markerColumn = columnAt(text, mark.to);
    const padding = columnAt(text, end) - markerColumn;
    base +=
      markerColumn - columnAt(text, parent.from) + (padding > 4 ? 1 : padding);
  }
  return base + (node.name === "CodeBlock" ? 4 : 0);
}

function stripFenceIndent(
  value: string,
  indent: number,
  text: string,
  from: number,
): string {
  return value.replace(
    /(^|\n)([ \t]+)/g,
    (_, newline: string, spaces: string, offset: number) => {
      let removed = 0;
      let i = 0;
      for (; i < spaces.length && removed < indent; i++) {
        const column =
          spaces[i] === "\t"
            ? columnAt(text, from + offset + newline.length + i)
            : 0;
        removed += spaces[i] === "\t" ? 4 - (column % 4) : 1;
      }
      return (
        newline + " ".repeat(Math.max(0, removed - indent)) + spaces.slice(i)
      );
    },
  );
}

function codeText(text: string, node: ChatNode): string {
  const chunks = node.getChildren("CodeText");
  const fenced = node.name === "FencedCode";
  const base = containerIndent(text, node, node.from);
  const indent = fenced ? Math.max(0, columnAt(text, node.from) - base) : 0;
  return chunks
    .map((chunk, index) => {
      // Lezer consumes a whole tab even when only part belongs to the container.
      const overflow =
        text[chunk.from - 1] === "\t"
          ? Math.min(
              3,
              Math.max(
                0,
                columnAt(text, chunk.from) -
                  containerIndent(text, node, chunk.from),
              ),
            )
          : 0;
      const raw = " ".repeat(overflow) + text.slice(chunk.from, chunk.to);
      const value = indent
        ? stripFenceIndent(raw, indent, text, chunk.from - overflow)
        : raw;
      return index === chunks.length - 1 && text[chunk.to] === "\n"
        ? value.replace(/\r$/, "")
        : value;
    })
    .join("");
}

function markdown(
  doc: ShellDocument,
  text: string,
  node: ChatNode,
  depth = 0,
  from = node.from,
  to = node.to,
  renderFence?: RenderFence,
): ShellElement {
  const { name } = node;
  const source = text.slice(from, to);
  if (depth >= 48) return h(doc, "span", {}, source);
  if (name === "HorizontalRule") return h(doc, "hr");
  if (name === "FencedCode" || name === "CodeBlock") {
    const content = codeText(text, node);
    if (name === "FencedCode" && renderFence) {
      const info = node.getChild("CodeInfo");
      return renderFence({
        offset: node.from,
        info: info ? text.slice(info.from, info.to) : "",
        content,
      });
    }
    return h(doc, "pre", {}, h(doc, "code", {}, content));
  }
  if (name === "Escape") return h(doc, "span", {}, source.slice(1));
  if (name === "HardBreak") return h(doc, "br");
  // Links, images and HTML are deliberately inert, including their destinations.
  const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
  const tag = heading ? "h" + heading[1] : blockTags[name];
  if (!tag) return h(doc, "span", {}, source);
  const el = h(
    doc,
    tag,
    name === "OrderedList" ? { start: /^\d+/.exec(source)?.[0] ?? "1" } : {},
  );
  let cursor = from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.to <= from) continue;
    if (child.from >= to) break;
    if (child.from > cursor)
      el.append(doc.createTextNode(text.slice(cursor, child.from)));
    if (!child.name.endsWith("Mark"))
      el.append(
        markdown(
          doc,
          text,
          child,
          depth + 1,
          child.from,
          child.to,
          renderFence,
        ),
      );
    cursor = child.to;
  }
  if (cursor < to) el.append(doc.createTextNode(text.slice(cursor, to)));
  return el;
}

export function renderInertMarkdown(
  doc: ShellDocument,
  text: string,
): ShellElement {
  const content = h(doc, "div", { class: "artifact-document" });
  for (
    let node = parser.parse(text).topNode.firstChild;
    node;
    node = node.nextSibling
  )
    content.append(markdown(doc, text, node));
  return content;
}

type Controls = (id: string) => CardControls;
const previewControls: Controls = () => ({
  disabled: true,
  draft: {},
  onDispatchAction: () => {},
});
export class StreamRenderer {
  readonly element: ShellElement;
  private text = "";
  private source = "";
  private streamed = false;
  private fragments: readonly TreeFragment[] = [];
  private slots: ShellElement[] = [];
  private parts: {
    from: number;
    to: number;
    name: string;
    el: ShellElement;
  }[] = [];
  constructor(
    private doc: ShellDocument,
    private controls: Controls = previewControls,
    private renderFence?: RenderFence,
  ) {
    this.element = h(doc, "div", { class: "gen-message" });
  }

  append(chunk: string, final = false) {
    if (!final && !this.streamed) {
      this.streamed = true;
      this.element.setAttribute("class", "gen-message gen-stream");
    }
    this.source += chunk;
    const safe = redactChatText(this.source);
    // A new chunk can complete a token in an earlier parse fragment.
    if (!safe.startsWith(this.text)) {
      this.fragments = [];
      this.parts = [];
      this.text = "";
    }
    const start = this.text.length;
    this.text = safe;
    const tree = chatParser.parse(
      this.text,
      TreeFragment.applyChanges(this.fragments, [
        { fromA: start, toA: start, fromB: start, toB: this.text.length },
      ]),
    );
    this.fragments = TreeFragment.addTree(tree);
    const ids = new Set<string>();
    const contentEnd = this.text.trimEnd().length;
    const next: typeof this.parts = [];
    for (const { node: n, from, to, card: isCard } of messageParts(
      tree.topNode,
    )) {
      const prev = this.parts[next.length];
      const card = isCard
        ? readCard(
            this.text.slice(from, to),
            from,
            !final && to >= contentEnd,
            ids,
          )
        : undefined;
      const renderFence = final ? this.renderFence : undefined;
      const name = card?.kind ?? (renderFence ? `final:${n.name}` : n.name);
      let el: ShellElement;
      if (
        prev &&
        prev.from === from &&
        prev.name === name &&
        (prev.to === to || name === "loading")
      )
        el = prev.el;
      else if (card?.kind === "loading")
        el = h(
          this.doc,
          "div",
          { class: "gen-card gen-skeleton", role: "status" },
          "Loading component…",
          h(
            this.doc,
            "div",
            { class: "gen-skeleton-lines", "aria-hidden": "true" },
            h(this.doc, "span", {}),
            h(this.doc, "span", {}),
            h(this.doc, "span", {}),
          ),
        );
      else if (card?.kind === "invalid")
        el = h(
          this.doc,
          "section",
          { class: "gen-card gen-invalid" },
          h(this.doc, "p", {}, "This component could not be displayed."),
          h(
            this.doc,
            "details",
            {},
            h(this.doc, "summary", {}, "View Raw Data"),
            h(this.doc, "pre", {}, card.raw),
          ),
        );
      else if (card?.kind === "ready")
        el = renderComponent(
          this.doc,
          card.id,
          card.component,
          this.controls(card.id),
        );
      else el = markdown(this.doc, this.text, n, 0, from, to, renderFence);
      next.push({ from, to, name, el });
    }
    // Updating the tail must not detach a completed card with a focused input.
    for (const [i, part] of next.entries()) {
      if (part.el === this.parts[i]?.el) continue;
      const slot = this.slots[i];
      if (slot) slot.replaceChildren(part.el);
      else {
        const added = h(this.doc, "div", { class: "gen-part" }, part.el);
        this.slots.push(added);
        this.element.append(added);
      }
    }
    if (next.length < this.slots.length) {
      this.slots.length = next.length;
      this.element.replaceChildren(...this.slots);
    }
    this.parts = next;
  }
}
