import type { Parser, SyntaxNode } from "@lezer/common";
import type { CallIndex, CallSource } from "./call-index";

export function parsedFiles(
  files: CallSource[],
  parser: Parser,
  graph: CallIndex,
) {
  return files.flatMap((file) => {
    graph.check();
    const parse = parser.startParse(file.text);
    let tree = parse.advance();
    while (!tree) {
      graph.check();
      tree = parse.advance();
    }
    let depth = 0;
    let valid = true;
    tree.iterate({
      enter(node) {
        if (!valid || node.type.isError || depth >= 256) {
          valid = false;
          return false;
        }
        depth++;
      },
      leave() {
        depth--;
      },
    });
    // Don't bind names across error-recovery nodes or incomplete scopes.
    if (!valid) {
      graph.complete = false;
      return [];
    }
    const text = (node: SyntaxNode) => file.text.slice(node.from, node.to);
    return [{ file, root: tree.topNode, text }];
  });
}

export function children(node: SyntaxNode) {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling)
    result.push(child);
  return result;
}
