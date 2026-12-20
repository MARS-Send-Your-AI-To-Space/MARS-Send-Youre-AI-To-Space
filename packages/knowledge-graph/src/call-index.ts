import { MAX_RENAME_SITES, type RenameSite } from "@mars/contracts";
import type { GraphEdge, GraphNode } from "./schema";

export type CallOwner = GraphNode | null | undefined;

export function callSource({ path, text }: { path: string; text: string }) {
  const starts = [0];
  for (const match of text.matchAll(/\r\n?|\n|[\u2028\u2029]/g))
    starts.push(match.index + match[0].length);
  const position = (offset: number) => {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if ((starts[mid] ?? 0) <= offset) low = mid;
      else high = mid;
    }
    return { line: low + 1, column: offset - (starts[low] ?? 0) + 1 };
  };
  return { path, text, position };
}

export type CallSource = ReturnType<typeof callSource>;

/** An edge represents a pair of functions; a rename site represents one specific token. */
export class CallIndex {
  readonly nodes: GraphNode[] = [];
  readonly edges: GraphEdge[] = [];
  readonly rename: { files: string[]; sites: RenameSite[] } = {
    files: [],
    sites: [],
  };
  private readonly modules = new Map<string, GraphNode>();
  private readonly pairs = new Set<string>();
  private readonly fileIds = new Map<string, number>();

  constructor(
    public complete: boolean,
    readonly check: () => void,
  ) {}

  private add(file: CallSource, label: string, offset?: number) {
    if (this.nodes.length >= 180 || label.length > 512) {
      this.complete = false;
      return;
    }
    const node: GraphNode = {
      id: String(this.nodes.length),
      label,
      kind: offset === undefined ? "file" : "symbol",
      source_file: file.path,
      source_location:
        offset === undefined ? null : String(file.position(offset).line),
      community: null,
      callable: offset !== undefined,
    };
    this.nodes.push(node);
    return node;
  }

  define(file: CallSource, label: string, offset: number, renameable = true) {
    const symbol = this.add(file, label, offset);
    if (symbol && renameable) this.site(file, offset, symbol, "definition");
    return symbol;
  }

  site(
    file: CallSource,
    offset: number,
    target: GraphNode,
    kind: RenameSite["kind"],
  ) {
    if (this.rename.sites.length >= MAX_RENAME_SITES) {
      this.complete = false;
      return;
    }
    let id = this.fileIds.get(file.path);
    if (id === undefined) {
      id = this.rename.files.push(file.path) - 1;
      this.fileIds.set(file.path, id);
    }
    this.rename.sites.push({
      target: target.id,
      file: id,
      ...file.position(offset),
      kind,
    });
  }

  // null is module scope. Don't assign calls from unindexed bodies to an enclosing function.
  call(file: CallSource, offset: number, owner: CallOwner, target: GraphNode) {
    this.check();
    if (owner === undefined || owner === target) return;
    let source = owner ?? this.modules.get(file.path);
    if (!source) {
      source = this.add(file, file.path.slice(file.path.lastIndexOf("/") + 1));
      if (!source) return;
      this.modules.set(file.path, source);
    }
    const key = `${source.id}:${target.id}`;
    if (this.pairs.has(key)) return;
    if (this.edges.length >= 360) {
      this.complete = false;
      return;
    }
    this.pairs.add(key);
    this.edges.push({
      source: source.id,
      target: target.id,
      relation: "calls",
      confidence: "EXTRACTED",
      source_file: file.path,
      source_location: String(file.position(offset).line),
    });
  }
}
