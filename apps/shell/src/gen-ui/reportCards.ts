import { createPatch, OMIT_HEADERS } from "diff/lib/patch/create.js";
import { h, type ShellDocument } from "../renderer/dom";
import type { CardControls } from "./components";
import { fileCounts, snippetDisclosure } from "./decisionCards";
import type { Props } from "./registry";

export function diffBlock(doc: ShellDocument, file: string, lines: string[]) {
  return h(
    doc,
    "pre",
    {
      class: "gen-diff",
      tabindex: "0",
      dir: "ltr",
      "aria-label": `Changes in ${file}`,
    },
    ...lines.map((line) =>
      h(
        doc,
        "span",
        {
          class: line.startsWith("+")
            ? "added"
            : line.startsWith("-")
              ? "removed"
              : "context",
        },
        `${line}\n`,
      ),
    ),
  );
}

export function renderCodeDiff(
  doc: ShellDocument,
  { file, before, after }: Props<"CodeDiff">,
) {
  const endings = new Set(
    [before, after].flatMap((text) => text.match(/\r\n?|\n/g) ?? []),
  );
  // jsdiff splits on LF. Keep mixed endings distinct from literal marker text.
  const normalize = (text: string) =>
    endings.size > 1
      ? text
          .replaceAll("␍", "␍␍")
          .replaceAll("\r\n", "␍\n")
          .replaceAll("\r", "␍ (no LF)\n")
      : text.replace(/\r\n?/g, "\n");
  const patch = createPatch(
    file,
    normalize(before),
    normalize(after),
    undefined,
    undefined,
    {
      context: 3,
      headerOptions: OMIT_HEADERS,
    },
  );
  const lines = before === after ? [] : patch.split("\n").slice(0, -1);
  return h(
    doc,
    "div",
    { class: "gen-decision-content" },
    h(
      doc,
      "div",
      { class: "gen-step-heading" },
      h(doc, "strong", { dir: "ltr" }, file),
      fileCounts(
        doc,
        lines.filter((line) => line.startsWith("+")).length,
        lines.filter((line) => line.startsWith("-")).length,
      ),
    ),
    lines.length
      ? diffBlock(doc, file, lines)
      : h(doc, "p", { class: "gen-note" }, "No changes"),
    endings.size > 1 && patch.includes("␍")
      ? h(
          doc,
          "p",
          { class: "gen-note" },
          "␍ marks a carriage return.",
          patch.includes("␍␍") ? " Literal ␍ characters are doubled." : null,
        )
      : null,
  );
}

export function renderTestResults(
  doc: ShellDocument,
  props: Props<"TestResults">,
  controls: CardControls,
) {
  const { passed, failed, skipped, durationMs, failures = [] } = props;
  const total = passed + failed + skipped;
  return h(
    doc,
    "div",
    { class: "gen-decision-content" },
    h(
      doc,
      "div",
      { class: "gen-step-heading" },
      h(doc, "strong", {}, `${total} ${total === 1 ? "test" : "tests"}`),
      h(
        doc,
        "span",
        { class: "gen-summary-meta" },
        ...(["passed", "failed", "skipped"] as const).map((status) =>
          h(
            doc,
            "span",
            { class: "gen-badge gen-step-status", "data-status": status },
            `${props[status]} ${status}`,
          ),
        ),
        durationMs !== undefined
          ? h(doc, "span", {}, `${durationMs} ms`)
          : null,
      ),
    ),
    failures.length
      ? h(
          doc,
          "div",
          {},
          h(
            doc,
            "strong",
            {},
            failures.length < failed
              ? `Showing ${failures.length} of ${failed} failures`
              : "Failures",
          ),
          h(
            doc,
            "ul",
            { class: "gen-plan-steps gen-summary-rows" },
            ...failures.map(({ name, output }, index) =>
              h(
                doc,
                "li",
                { class: "gen-plan-step" },
                h(doc, "strong", {}, name),
                snippetDisclosure(
                  doc,
                  controls,
                  index,
                  "View output",
                  name,
                  output,
                ),
              ),
            ),
          ),
        )
      : null,
  );
}
