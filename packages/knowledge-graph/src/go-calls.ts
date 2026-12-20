import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/go";
import type { CallIndex, CallOwner, CallSource } from "./call-index";
import type { GraphNode } from "./schema";
import { children, parsedFiles } from "./syntax";

function ungroupType(node: SyntaxNode): SyntaxNode {
  const inner = node.getChild("ParenthesizedType");
  return inner ? ungroupType(inner) : node;
}

function parameterType(param: SyntaxNode | null | undefined) {
  if (!param || param.getChild("...")) return;
  const type = ungroupType(param);
  const pointer = type.getChild("PointerType");
  const value = pointer ? ungroupType(pointer) : type;
  return value.getChild("ParameterizedType") ?? value;
}

function receiverType(method: SyntaxNode) {
  return parameterType(method.getChild("Parameters")?.getChild("Parameter"));
}

function isCall(name: SyntaxNode) {
  let node = name;
  while (node.parent) {
    const parent = node.parent;
    if (parent.name === "CallExpr") return parent.from === node.from;
    if (
      parent.name !== "ParenthesizedExpr" &&
      parent.name !== "ParameterizedExpr" &&
      !(
        (parent.name === "BinaryExp" || parent.name === "UnaryExp") &&
        parent.to === node.to
      )
    )
      return false;
    node = parent;
  }
  return false;
}

export function indexGo(files: CallSource[], graph: CallIndex) {
  // Go package identity includes the directory, not just the package clause.
  const packages = new Map<string, Map<string, GraphNode | undefined>>();
  const units = parsedFiles(files, parser, graph).map(
    ({ file, root, text }) => {
      const pkg = root.getChild("PackageClause")?.getChild("DefName");
      const key =
        file.path.slice(0, file.path.lastIndexOf("/") + 1) +
        (pkg ? text(pkg) : file.path);
      const names =
        packages.get(key) ?? new Map<string, GraphNode | undefined>();
      packages.set(key, names);
      const owners = new Map<number, GraphNode>();
      for (const fn of children(root)) {
        const method = fn.name === "MethodDecl";
        if (!method && fn.name !== "FunctionDecl") continue;
        const name = fn.getChild(method ? "FieldName" : "DefName");
        if (!name || !fn.getChild("Block")) continue;
        const label = text(name);
        if (label === "_") continue;
        const initializer = !method && label === "init";
        const type = method
          ? receiverType(fn)?.getChild("TypeName")
          : undefined;
        if (method && !type) continue;
        const key = type ? `${text(type)}.${label}` : label;
        const entry = graph.define(file, label, name.from, !initializer);
        if (entry) owners.set(fn.from, entry);
        // Go permits multiple init blocks; none declares a callable package identifier.
        if (initializer) continue;
        if (names.has(key)) {
          graph.complete = false;
          names.set(key, undefined);
        } else names.set(key, entry);
      }
      return { file, root, text, names, owners };
    },
  );

  for (const { file, root, text, names, owners } of units) {
    graph.check();
    // Local bindings hide package names, but declared concrete types allow method resolution.
    const concreteType = (
      node: SyntaxNode,
      locals: Map<string, string | undefined>,
    ) => {
      const type = parameterType(node)?.getChild("TypeName");
      return type && !locals.has(text(type)) ? text(type) : undefined;
    };
    const visit = (
      node: SyntaxNode,
      owner: CallOwner,
      locals: Map<string, string | undefined>,
    ) => {
      graph.check();
      switch (node.name) {
        case "FunctionDecl":
        case "MethodDecl":
        case "FunctionLiteral":
          owner = owners.get(node.from);
          locals = new Map(locals);
          // Receiver type arguments declare names, unlike ordinary parameter type arguments.
          if (node.name === "MethodDecl")
            for (const name of receiverType(node)
              ?.getChild("TypeArgs")
              ?.getChildren("TypeName") ?? [])
              locals.set(text(name), undefined);
          for (const param of node
            .getChild("TypeParams")
            ?.getChildren("TypeParam") ?? []) {
            const name = param.getChild("TypeName");
            if (name) locals.set(text(name), undefined);
          }
          for (const args of node.getChildren("Parameters"))
            for (const param of args.getChildren("Parameter")) {
              const concrete = concreteType(param, locals);
              for (const name of param.getChildren("DefName"))
                locals.set(text(name), concrete);
            }
          break;
        case "ImportSpec": {
          const alias = node.getChild("DefName");
          const path = node.getChild("String");
          if (alias) locals.set(text(alias), undefined);
          else if (path)
            locals.set(
              text(path).slice(1, -1).split("/").at(-1) ?? "",
              undefined,
            );
          return;
        }
        case "Block":
        case "IfStatement":
        case "ForStatement":
        case "SwitchStatement":
        case "TypeSwitchStatement":
          locals = new Map(locals);
          break;
        case "SwitchBlock":
        case "SelectBlock": {
          const guard =
            node.parent?.name === "TypeSwitchStatement"
              ? node.parent.getChild("DefName")
              : null;
          let branch = new Map(locals);
          for (const child of children(node)) {
            if (child.name === "Case") {
              branch = new Map(locals);
              if (guard)
                branch.set(
                  text(guard),
                  child.getChild(",") ? undefined : concreteType(child, locals),
                );
            }
            visit(child, owner, branch);
          }
          return;
        }
        case "VariableName": {
          if (node.parent?.name === "Key") return;
          const name = text(node);
          const selector =
            node.parent?.name === "SelectorExpr" ? node.parent : undefined;
          const field = selector?.getChild("FieldName");
          const type = locals.get(name);
          if (selector ? !type || !field : locals.has(name)) return;
          const target = names.get(field ? `${type}.${text(field)}` : name);
          if (!target) return;
          const call = isCall(selector ?? node);
          const offset = (field ?? node).from;
          if (call) graph.call(file, offset, owner, target);
          graph.site(file, offset, target, call ? "call" : "reference");
          return;
        }
      }
      for (const child of children(node)) visit(child, owner, locals);
      // Short declarations take effect after the RHS, including in 'f := f()'.
      if (
        owner !== null &&
        [
          "VarDecl",
          "VarSpec",
          "ConstSpec",
          "TypeSpec",
          "RangeClause",
          "ReceiveStatement",
        ].includes(node.name)
      ) {
        for (const name of node.getChildren("DefName"))
          locals.set(text(name), undefined);
      }
    };
    visit(root, null, new Map());
  }
}
