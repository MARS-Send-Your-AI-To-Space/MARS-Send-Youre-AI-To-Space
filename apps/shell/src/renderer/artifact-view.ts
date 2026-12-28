import { type Fence, renderInertMarkdown } from "../gen-ui/StreamRenderer";
import type { ClipboardApi } from "../shared/clipboard";
import type { ArtifactView } from "./artifact-data";
import { disclosure, h, type ShellDocument, type ShellElement } from "./dom";
import { untrusted } from "./untrusted";

export type ArtifactMode = "preview" | "source";
export type ChatArtifact = {
  id: string;
  title: string;
  language: string;
  content: string;
};

const languageLabels = new Map([
  ["md", "Markdown"],
  ["markdown", "Markdown"],
  ["json", "JSON"],
  ["js", "JavaScript"],
  ["ts", "TypeScript"],
  ["html", "HTML"],
  ["text", "Text"],
]);
const languageLabel = (language: string) =>
  languageLabels.get(language) ?? language;

export function chatArtifact(messageIndex: number, fence: Fence): ChatArtifact {
  const [raw = "", ...name] = fence.info.trim().split(/\s+/);
  const language = /^[\w#+.-]{1,30}$/.test(raw) ? raw.toLowerCase() : "text";
  const title =
    name
      .join(" ")
      .replace(/^(?:file(?:name)?=)/i, "")
      .replace(/^["']|["']$/g, "")
      .slice(0, 160) || `${languageLabel(language)} snippet`;
  return {
    id: `${messageIndex}:${fence.offset}`,
    title,
    language,
    content: fence.content,
  };
}

export function renderArtifactCard(
  doc: ShellDocument,
  artifact: ChatArtifact,
  open: (id: string) => void,
): ShellElement {
  const card = h(
    doc,
    "button",
    {
      type: "button",
      class: "artifact-card",
      "data-focus-key": `artifact-card:${artifact.id}`,
    },
    h(doc, "strong", {}, artifact.title),
    h(doc, "span", {}, `${languageLabel(artifact.language)} · Open ↗`),
  );
  card.addEventListener("click", () => open(artifact.id));
  return card;
}

// Parse only to validate: reserializing would lose duplicate keys and numeric precision.
function formatArtifactJson(content: string): string {
  JSON.parse(content);
  const tokens =
    content.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:]+/g) ?? [];
  let depth = 0;
  let output = "";
  const line = () => `\n${"  ".repeat(depth)}`;
  for (const [i, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      if (++depth > 64) return content;
      output += token;
      if (tokens[i + 1] !== (token === "{" ? "}" : "]")) output += line();
    } else if (token === "}" || token === "]") {
      depth--;
      if (tokens[i - 1] !== (token === "}" ? "{" : "[")) output += line();
      output += token;
    } else if (token === ",") output += `,${line()}`;
    else if (token === ":") output += ": ";
    else output += token;
    if (output.length > 1_000_000) return content;
  }
  return output;
}

function source(doc: ShellDocument, text: string): ShellElement {
  return h(doc, "pre", { class: "artifact-source" }, h(doc, "code", {}, text));
}

function preview(
  doc: ShellDocument,
  language: string,
  text: string,
): ShellElement {
  if (language === "md" || language === "markdown")
    return renderInertMarkdown(doc, text);
  if (language !== "json") return source(doc, text);
  try {
    return source(doc, formatArtifactJson(text));
  } catch {
    return h(
      doc,
      "div",
      {},
      h(doc, "p", {}, "This isn’t valid JSON. Showing the original source."),
      source(doc, text),
    );
  }
}

function copyControl(
  doc: ShellDocument,
  text: string,
  clipboard: ClipboardApi,
): ShellElement {
  const button = h(
    doc,
    "button",
    { type: "button", "data-focus-key": "artifact-copy" },
    "Copy source",
  );
  const status = h(doc, "span", {
    role: "status",
    class: "artifact-copy-status",
  });
  button.addEventListener("click", async () => {
    try {
      status.textContent = (await clipboard.writeText(text)).ok
        ? "Copied"
        : "Could not copy";
    } catch {
      status.textContent = "Could not copy";
    }
  });
  return h(doc, "div", { class: "artifact-copy" }, button, status);
}

export function renderArtifactWorkspace(
  doc: ShellDocument,
  state: {
    artifacts: ChatArtifact[];
    active: ChatArtifact;
    mode: ArtifactMode;
    clipboard?: ClipboardApi | undefined;
    onSelect(id: string): void;
    onMode(mode: ArtifactMode): void;
    onClose(): void;
  },
): ShellElement {
  const { active, artifacts, mode } = state;
  const close = h(
    doc,
    "button",
    { type: "button", "aria-label": "Close artifact" },
    "Close",
  );
  close.addEventListener("click", state.onClose);
  const select = h(
    doc,
    "select",
    { "aria-label": "Choose artifact", "data-focus-key": "artifact-select" },
    ...artifacts.map((artifact) =>
      h(
        doc,
        "option",
        { value: artifact.id, selected: artifact.id === active.id },
        artifact.title,
      ),
    ),
  );
  select.addEventListener("change", () => {
    if (select.value) state.onSelect(select.value);
  });
  const modeButton = (value: ArtifactMode, label: string) => {
    const button = h(
      doc,
      "button",
      {
        type: "button",
        "aria-pressed": String(value === mode),
        "data-focus-key": `artifact-${value}`,
      },
      label,
    );
    button.addEventListener("click", () => state.onMode(value));
    return button;
  };
  const root = h(
    doc,
    "aside",
    { class: "artifact-workspace", "aria-labelledby": "artifact-heading" },
    h(
      doc,
      "header",
      { class: "artifact-toolbar" },
      h(
        doc,
        "h2",
        {
          id: "artifact-heading",
          tabindex: "-1",
          "data-focus-key": "artifact-heading",
        },
        active.title,
      ),
      close,
    ),
    artifacts.length > 1 ? select : null,
    h(
      doc,
      "div",
      { class: "artifact-toolbar" },
      h(
        doc,
        "div",
        {
          class: "artifact-modes",
          role: "group",
          "aria-label": "Artifact view",
        },
        modeButton("preview", "Preview"),
        modeButton("source", "Source"),
      ),
      state.clipboard
        ? copyControl(doc, active.content, state.clipboard)
        : null,
    ),
    h(
      doc,
      "div",
      {
        class: "artifact-canvas",
        role: "region",
        tabindex: "0",
        "aria-label": "Artifact content",
      },
      mode === "source"
        ? source(doc, active.content)
        : preview(doc, active.language, active.content),
    ),
    h(
      doc,
      "footer",
      { class: "muted" },
      `${languageLabel(active.language)} · Read-only · Not executed`,
    ),
  );
  root.addEventListener("keydown", (event) => {
    if ((event as { key?: string }).key !== "Escape") return;
    event.preventDefault?.();
    state.onClose();
  });
  return root;
}

export function renderTaskArtifact(
  doc: ShellDocument,
  artifact: ArtifactView,
): ShellElement {
  const { ref, content, status } = artifact;
  const media = ref.media_type.split(";")[0]?.trim().toLowerCase();
  const language = media?.split("/")[1] ?? "text";
  const provenance = `artifact ${ref.artifact_id} · sha256 verified`;
  return h(
    doc,
    "article",
    { class: "artifact" },
    h(
      doc,
      "p",
      {},
      `${ref.artifact_id} · ${ref.media_type} · ${ref.byte_length} bytes`,
    ),
    status === "verified" && content !== undefined
      ? disclosure(
          doc,
          "task-artifact-preview",
          `artifact:${ref.artifact_id}`,
          "Read-only preview",
          h(
            doc,
            "p",
            { class: "muted" },
            "SHA-256 verified · untrusted content",
          ),
          preview(doc, language, content.replace(/^\uFEFF/, "")),
          disclosure(
            doc,
            "task-artifact-source",
            `artifact-source:${ref.artifact_id}`,
            "Original source",
            untrusted(doc, content, provenance),
          ),
        )
      : h(
          doc,
          "p",
          { class: status === "rejected" ? "error" : "muted" },
          status === "rejected"
            ? "rejected: sha256 mismatch"
            : (artifact.message ?? "not rendered"),
        ),
  );
}
