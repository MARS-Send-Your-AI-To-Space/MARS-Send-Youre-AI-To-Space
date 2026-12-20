import type { Parser, SyntaxNode, Tree } from "@lezer/common";
import type { CallIndex, CallSource } from "./call-index";

export function parsedFiles(
  files: CallSource[],
  parser: Parser,
  graph: CallIndex,
  retrySource?: (file: CallSource, tree: Tree) => string | undefined,
) {
  const parseSource = (source: string) => {
    graph.check();
    const parse = parser.startParse(source);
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
    return { tree, valid };
  };
  return files.flatMap((file) => {
    let { tree, valid } = parseSource(file.text);
    if (!valid && retrySource) {
      const retry = retrySource(file, tree);
      if (retry) ({ tree, valid } = parseSource(retry));
    }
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
