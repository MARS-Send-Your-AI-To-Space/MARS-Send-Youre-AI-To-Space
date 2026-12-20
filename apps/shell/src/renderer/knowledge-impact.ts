import { h, type ShellDocument, type ShellElement } from "./dom";

type Call = {
  source: string;
  target: string;
  relation: string;
  confidence: string;
  line?: number | undefined;
};
type Caller = { edge: Call; distance: number };
type SymbolNode = {
  id: string;
  label: string;
  file?: string | null | undefined;
};

/** Follow incoming calls, not undirected neighbours. Keep one shortest route per caller. */
export function callerImpact(edges: Call[], selected: string) {
  const callers = new Map<string, Caller>();
  let frontier = new Set([selected]);
  for (let distance = 1; distance <= 3 && frontier.size; distance++) {
    const next = new Set<string>();
    for (const edge of edges) {
      if (
        edge.relation !== "calls" ||
        edge.confidence !== "EXTRACTED" ||
        !frontier.has(edge.target) ||
        edge.source === selected ||
        callers.has(edge.source)
      )
        continue;
      callers.set(edge.source, { edge, distance });
      next.add(edge.source);
    }
    frontier = next;
  }
  return callers;
}

export function renderCallerImpact(
  doc: ShellDocument,
  callers: Map<string, Caller>,
  nodes: Map<string, SymbolNode>,
  select: (id: string) => void,
): ShellElement {
  const direct = [...callers.values()].filter((c) => c.distance === 1).length;
  const section = h(
    doc,
    "section",
    { class: "caller-impact", "aria-label": "Edit impact" },
    h(doc, "h3", {}, "Edit impact"),
    h(
      doc,
      "p",
      { class: "muted" },
      callers.size
        ? `${direct} direct · ${callers.size - direct} indirect · up to 3 hops`
        : "No callers found in this index.",
    ),
  );
  for (const [id, { edge, distance }] of [...callers].slice(0, 30)) {
    const caller = nodes.get(id);
    if (!caller) continue;
    const button = h(
      doc,
      "button",
      { type: "button", class: "related-node", "data-caller": id },
      caller.label,
      h(
        doc,
        "small",
        {},
        distance === 1
          ? "Direct"
          : `${distance} hops via ${nodes.get(edge.target)?.label}`,
      ),
      h(
        doc,
        "small",
        {},
        `${caller.file ?? ""}${edge.line ? `:${edge.line}` : ""}`,
      ),
    );
    button.addEventListener("click", () => select(id));
    section.append(button);
  }
  if (callers.size > 30)
    section.append(
      h(doc, "p", { class: "muted" }, "Showing the first 30 callers."),
    );
  return section;
}
