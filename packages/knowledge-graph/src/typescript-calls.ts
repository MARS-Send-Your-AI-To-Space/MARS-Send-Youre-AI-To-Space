import type TS from "typescript";
import type { CallIndex, CallOwner, CallSource } from "./call-index";
import type { GraphNode } from "./schema";

export async function indexScripts(sources: CallSource[], graph: CallIndex) {
  const { check } = graph;
  const ts = await import("typescript");
  check();
  const root = "/workspace/";
  const files = new Map<string, CallSource>(
    sources.map((file) => [root + file.path, file]),
  );
  const options: TS.CompilerOptions = {
    noLib: true,
    allowJs: true,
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
    readFile: (path) => files.get(path)?.text,
    fileExists: (path) => files.has(path),
    getSourceFile(path, version) {
      check();
      const text = files.get(path)?.text;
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
  const declarations = new Map<TS.Declaration, GraphNode>();
  if (program.getSyntacticDiagnostics().length) graph.complete = false;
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
    const source = files.get(file.fileName);
    if (!source) continue;
    const add = (name: TS.Identifier) =>
      graph.define(source, name.text, name.getStart(file));
    const index = (node: TS.Node) => {
      if (ts.isFunctionDeclaration(node) && node.body && node.name) {
        const entry = add(node.name);
        if (entry) declarations.set(node, entry);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const fn = constFunction(node);
        const entry = fn && add(node.name);
        if (fn && entry) {
          declarations.set(node, entry);
          declarations.set(fn, entry);
        }
      }
      ts.forEachChild(node, index);
    };
    index(file);
  }
  // Follow import/export chains for calls, but never rewrite an explicit local alias.
  const resolve = (name: TS.Identifier) => {
    const parent = name.parent;
    let symbol =
      ts.isShorthandPropertyAssignment(parent) && parent.name === name
        ? checker.getShorthandAssignmentValueSymbol(parent)
        : checker.getSymbolAtLocation(name);
    let rename = true;
    const seen = new Set<TS.Symbol>();
    while (symbol && !seen.has(symbol)) {
      seen.add(symbol);
      const declaration = symbol.declarations?.find((item) =>
        declarations.has(item),
      );
      if (declaration) {
        const target = declarations.get(declaration);
        if (target)
          return {
            target,
            rename:
              rename &&
              name.text === target.label &&
              !ts.isFunctionExpression(declaration),
          };
      }
      const alias = symbol.declarations?.[0];
      if (alias && ts.isShorthandPropertyAssignment(alias)) {
        // The object key is retained by expanding the shorthand at its declaration.
        rename = false;
        symbol = checker.getShorthandAssignmentValueSymbol(alias);
      } else if (symbol.flags & ts.SymbolFlags.Alias) {
        if (
          alias &&
          (ts.isImportClause(alias) ||
            ((ts.isImportSpecifier(alias) ||
              ts.isExportSpecifier(alias) ||
              ts.isBindingElement(alias)) &&
              alias.propertyName))
        )
          rename = false;
        symbol = checker.getImmediateAliasedSymbol(symbol);
      } else return;
    }
  };
  const isCall = (name: TS.Identifier) => {
    let node: TS.Node = name;
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      node = node.parent;
    while (
      ts.isParenthesizedExpression(node.parent) ||
      ts.isNonNullExpression(node.parent)
    )
      node = node.parent;
    const parent = node.parent;
    return (
      (ts.isCallExpression(parent) && parent.expression === node) ||
      ((ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent)) &&
        parent.tagName === node)
    );
  };
  for (const file of program.getSourceFiles()) {
    check();
    const source = files.get(file.fileName);
    if (!source) continue;
    const record = (name: TS.Identifier, owner: CallOwner) => {
      const parent = name.parent;
      const definition =
        (ts.isFunctionDeclaration(parent) ||
          ts.isVariableDeclaration(parent)) &&
        parent.name === name;
      if (definition && declarations.has(parent)) return;
      const found = resolve(name);
      if (!found) return;
      const offset = name.getStart(file);
      const call = isCall(name);
      if (call) graph.call(source, offset, owner, found.target);
      if (!found.rename) return;
      // JSX treats a bare lowercase tag as an intrinsic, unlike <namespace.member />.
      if (
        (ts.isJsxOpeningElement(parent) ||
          ts.isJsxSelfClosingElement(parent) ||
          ts.isJsxClosingElement(parent)) &&
        parent.tagName === name
      ) {
        graph.site(source, offset, found.target, "jsx");
        return;
      }
      const kind = definition
        ? "definition"
        : call
          ? "call"
          : ts.isImportSpecifier(parent)
            ? "import"
            : ts.isExportSpecifier(parent)
              ? "export"
              : ts.isShorthandPropertyAssignment(parent)
                ? "shorthand"
                : "reference";
      graph.site(source, offset, found.target, kind);
    };
    const visit = (node: TS.Node, owner: CallOwner) => {
      if (ts.isFunctionLike(node)) owner = declarations.get(node);
      else if (ts.isClassLike(node) || ts.isModuleDeclaration(node))
        owner = undefined;
      if (ts.isIdentifier(node)) {
        check();
        record(node, owner);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(file, null);
  }
}
