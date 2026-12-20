import {
  DEFAULT_REPOSITORY_MAP_LIMITS,
  inventoryTypeScriptSources,
} from "@mars/context";
import type TS from "typescript";
import type { GraphEdge, GraphNode } from "./schema";
import type { GraphBinding } from "./service";

const limits = {
  ...DEFAULT_REPOSITORY_MAP_LIMITS,
  maxFiles: 80,
  maxFileBytes: 128 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxDirectoryEntries: 5_000,
  timeoutMs: 3_000,
};

/** Display only. Never persist this as a Graphify artifact or use it as prompt context. */
export async function typeScriptCallGraph(binding: GraphBinding) {
  if (!binding.approvals?.read) throw new Error("Read approval required");
  const started = performance.now();
  const check = () => {
    if (performance.now() - started > limits.timeoutMs)
      throw new Error("Code graph time limit");
  };
  const inventory = await inventoryTypeScriptSources(
    binding.cwd,
    limits,
    check,
  );
  const ts = await import("typescript");
  check();
  const root = "/workspace/";
  const files = new Map(
    inventory.files.map(({ path, text }) => [`${root}${path}`, text]),
  );
  const options: TS.CompilerOptions = {
    noLib: true,
    types: [],
    noEmit: true,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.Latest,
  };
  // No system host, tsconfig, plugins, package lookups on disk, or external roots.
  const host: TS.CompilerHost = {
    getCurrentDirectory: () => root,
    getCanonicalFileName: (name) => name,
    getDefaultLibFileName: () => "",
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => {},
    readFile: (path) => files.get(path),
    fileExists: (path) => files.has(path),
    getSourceFile(path, version) {
      check();
      const text = files.get(path);
      return text === undefined
        ? undefined
        : ts.createSourceFile(path, text, version, true);
    },
    resolveModuleNames(names, from) {
      return names.map((name) => {
        check();
        return /^\.{1,2}\//.test(name)
          ? ts.resolveModuleName(name, from, options, host).resolvedModule
          : undefined;
      });
    },
  };
  const program = ts.createProgram([...files.keys()], options, host);
  const checker = program.getTypeChecker();
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const declarations = new Map<TS.Declaration, GraphNode>();
  const seen = new Set<string>();
  let complete =
    inventory.complete && !program.getSyntacticDiagnostics().length;
  const line = (node: TS.Node, file: TS.SourceFile) =>
    String(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  const add = (file: TS.SourceFile, name?: TS.Identifier) => {
    const label =
      name?.text ?? file.fileName.slice(file.fileName.lastIndexOf("/") + 1);
    if (nodes.length >= 180 || label.length > 512) {
      complete = false;
      return undefined;
    }
    const node: GraphNode = {
      id: String(nodes.length),
      label,
      kind: name ? "symbol" : "file",
      source_file: file.fileName.slice(root.length),
      source_location: name ? line(name, file) : null,
      community: null,
      callable: !!name,
    };
    nodes.push(node);
    return node;
  };
  const constFunction = (node: TS.VariableDeclaration) => {
    if (
      !ts.isVariableDeclarationList(node.parent) ||
      !(node.parent.flags & ts.NodeFlags.Const)
    )
      return;
    let value = node.initializer;
    while (
      value &&
      (ts.isParenthesizedExpression(value) ||
        ts.isAsExpression(value) ||
        ts.isSatisfiesExpression(value) ||
        ts.isTypeAssertionExpression(value) ||
        ts.isNonNullExpression(value))
    )
      value = value.expression;
    if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)))
      return value;
  };
  // Index by declaration identity, not spelling: aliases resolve, shadowed names do not collide.
  for (const file of program.getSourceFiles()) {
    check();
    const index = (node: TS.Node) => {
      if (ts.isFunctionDeclaration(node) && node.body && node.name) {
        const entry = add(file, node.name);
        if (entry) declarations.set(node, entry);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const fn = constFunction(node);
        const entry = fn && add(file, node.name);
        if (fn && entry) {
          declarations.set(node, entry);
          declarations.set(fn, entry);
        }
      }
      ts.forEachChild(node, index);
    };
    index(file);
  }
  for (const file of program.getSourceFiles()) {
    check();
    let moduleNode: GraphNode | undefined;
    const recordCall = (callee: TS.Identifier, owner: GraphNode | null) => {
      check();
      let symbol = checker.getSymbolAtLocation(callee);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias)
        symbol = checker.getAliasedSymbol(symbol);
      // For overloads valueDeclaration can point at a signature with no body.
      const declaration = symbol?.declarations?.find((item) =>
        declarations.has(item),
      );
      const target = declaration && declarations.get(declaration);
      if (!target || target === owner) return;
      if (owner === null) moduleNode ??= add(file);
      const source = owner ?? moduleNode;
      if (!source) return;
      const key = `${source.id}:${target.id}`;
      if (seen.has(key)) return;
      if (edges.length >= 360) {
        complete = false;
        return;
      }
      seen.add(key);
      edges.push({
        source: source.id,
        target: target.id,
        relation: "calls",
        confidence: "EXTRACTED",
        source_file: source.source_file,
        source_location: line(callee, file),
      });
    };
    // null denotes module scope; undefined skips calls in unindexed bodies.
    const visit = (node: TS.Node, owner: GraphNode | null | undefined) => {
      if (ts.isFunctionLike(node)) {
        owner = declarations.get(node);
      } else if (ts.isClassLike(node) || ts.isModuleDeclaration(node))
        owner = undefined;
      if (
        owner !== undefined &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression)
      )
        recordCall(node.expression, owner);
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(file, null);
  }
  check();
  return {
    status: "ready" as const,
    artifact: {
      workspace: {
        workspace_id: binding.workspace_id,
        revision: binding.revision,
      },
      nodes,
      edges,
      complete,
      typescript_files: files.size,
    },
  };
}
