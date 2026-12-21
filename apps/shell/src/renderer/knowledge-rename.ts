import type { RenameSite } from "@mars/contracts";
import { h, type ShellDocument, type ShellElement } from "./dom";

export type RenameDraft = {
  key: string;
  value: string;
  open: boolean;
  preview: boolean;
};

const keywords = {
  py: new Set(
    "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
      " ",
    ),
  ),
  go: new Set(
    "_ init break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var".split(
      " ",
    ),
  ),
  js: new Set(
    "arguments eval await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield".split(
      " ",
    ),
  ),
};

function validName(name: string, file: string) {
  if (file.endsWith(".py"))
    return (
      /^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(name) &&
      !keywords.py.has(name)
    );
  if (file.endsWith(".go"))
    return /^[_\p{L}][_\p{L}\p{Nd}]*$/u.test(name) && !keywords.go.has(name);
  return (
    /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200c|\u200d)*$/u.test(name) &&
    !keywords.js.has(name)
  );
}

export function renderRenamePreview(
  doc: ShellDocument,
  symbol: { id: string; label: string; file?: string | null },
  byId: ReadonlyMap<string, { kind: string; label: string }>,
  rename: { files: string[]; sites: RenameSite[] },
  partial: boolean,
  draft: RenameDraft,
): ShellElement | null {
  const groups = new Map<number, RenameSite[]>();
  let count = 0;
  let jsxTag = false;
  for (const site of rename.sites) {
    if (`code:${site.target}` !== symbol.id || !rename.files[site.file])
      continue;
    const group = groups.get(site.file) ?? [];
    group.push(site);
    if (site.kind === "jsx") jsxTag = true;
    groups.set(site.file, group);
    count++;
  }
  if (!count || !symbol.file) return null;
  const python = symbol.file.endsWith(".py");
  const identifier = (name: string) => (python ? name.normalize("NFKC") : name);
  const total = `${count} ${count === 1 ? "location" : "locations"} in ${groups.size} ${groups.size === 1 ? "file" : "files"}`;
  const input = h(doc, "input", {
    id: "knowledge-rename",
    type: "text",
    required: true,
    placeholder: symbol.label,
    maxlength: "512",
    autocorrect: "off",
    autocapitalize: "none",
    autocomplete: "off",
    spellcheck: "false",
    "aria-describedby": "knowledge-rename-status",
    "data-focus-key": "knowledge-rename",
  });
  input.value = draft.value;
  const form = h(
    doc,
    "form",
    { "aria-label": "Rename preview" },
    h(doc, "label", { for: "knowledge-rename" }, "New name"),
    h(
      doc,
      "div",
      { class: "rename-controls" },
      input,
      h(doc, "button", { type: "submit" }, "Preview"),
    ),
  );
  const status = h(doc, "p", { id: "knowledge-rename-status", role: "status" });
  const results = h(doc, "div", { class: "rename-results" });
  const details = h(
    doc,
    "details",
    { class: "rename-preview", open: draft.open },
    h(
      doc,
      "summary",
      { "data-focus-key": "knowledge-rename-summary" },
      "Rename preview",
      h(doc, "small", {}, total),
    ),
    h(
      doc,
      "p",
      { class: partial ? "rename-partial" : "muted" },
      `${partial ? "Partial index — some locations may be missing. " : ""}Indexed references only. No files will change.`,
    ),
    form,
    status,
    results,
  );
  const preview = () => {
    const next = draft.value;
    const proposed = identifier(next);
    const unchanged = proposed === identifier(symbol.label);
    results.replaceChildren();
    const intrinsic = jsxTag && /^[a-z]/.test(next);
    if (unchanged || !validName(next, symbol.file ?? "") || intrinsic) {
      input.setAttribute("aria-invalid", "true");
      status.textContent = unchanged
        ? "Choose a different name."
        : intrinsic
          ? "Start with an uppercase letter to keep JSX tags linked to this component."
          : "Enter a valid identifier for this language.";
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    draft.preview = true;
    // File IDs survive path redaction. Sites don't carry lexical scopes or aliases.
    const clash = rename.sites.find((site) => {
      if (
        !groups.has(site.file) ||
        (site.kind !== "definition" &&
          site.kind !== "import" &&
          site.kind !== "export")
      )
        return false;
      const other = byId.get(`code:${site.target}`);
      return other?.kind === "symbol" && identifier(other.label) === proposed;
    });
    const warning = clash
      ? `Possible name collision: ${next} (${clash.kind} at ${rename.files[clash.file]}:${clash.line}:${clash.column}). Check scopes and aliases. `
      : "";
    status.textContent = `${warning}${total} · line:column`;
    for (const [id, sites] of groups) {
      const list = h(doc, "ul");
      for (const site of sites.sort(
        (a, b) => a.line - b.line || a.column - b.column,
      )) {
        const replacement =
          site.kind === "shorthand" ? `${symbol.label}: ${next}` : next;
        list.append(
          h(
            doc,
            "li",
            {},
            h(
              doc,
              "small",
              {},
              `${site.line}:${site.column} · ${site.kind === "jsx" ? "JSX tag" : site.kind}`,
            ),
            h(
              doc,
              "code",
              {},
              symbol.label,
              " → ",
              h(doc, "span", {}, replacement),
            ),
          ),
        );
      }
      results.append(h(doc, "h4", {}, rename.files[id]), list);
    }
  };
  details.addEventListener("toggle", () => {
    draft.open = details.getAttribute("open") !== null;
  });
  input.addEventListener("input", () => {
    draft.value = input.value ?? "";
    draft.preview = false;
    results.replaceChildren();
    input.removeAttribute("aria-invalid");
    status.textContent = "";
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault?.();
    preview();
  });
  if (draft.preview) preview();
  return details;
}
