import type { SyntaxNode, Tree } from "@lezer/common";
import { parser } from "@lezer/python";
import type { CallIndex, CallOwner, CallSource } from "./call-index";
import type { GraphNode } from "./schema";
import { children, parsedFiles } from "./syntax";

type Binding =
  | { kind: "function"; node: GraphNode }
  | { kind: "class"; scope: Scope }
  | { kind: "module"; path: string }
  | { kind: "import"; path: string; name: string; alias: boolean };

class Scope {
  readonly names = new Map<string, Binding | undefined>();
  readonly globals = new Set<string>();
  constructor(
    readonly parent: Scope | undefined,
    readonly owner: CallOwner,
    readonly isClass = false,
  ) {}

  bind(name: string, value?: Binding) {
    // An assignment anywhere in a function makes the name local to the whole body.
    // For multiple possible bindings, don't guess based on source order.
    const previous = this.names.get(name);
    if (
      previous?.kind === "module" &&
      value?.kind === "module" &&
      previous.path === value.path
    )
      return;
    this.names.set(name, this.names.has(name) ? undefined : value);
  }

  lookup(name: string): Binding | undefined {
    if (this.names.has(name)) return this.names.get(name);
    if (this.globals.has(name)) {
      let root: Scope = this;
      while (root.parent) root = root.parent;
      return root.names.get(name);
    }
    return this.parent?.lookup(name);
  }
}

function modulePath(file: CallSource) {
  return file.path
    .replace(/\.py$/, "")
    .replace(/(^|\/)__init__$/, "")
    .replaceAll("/", ".");
}

function importPath(file: CallSource, name: string) {
  const dots = /^\.+/.exec(name)?.[0].length ?? 0;
  if (!dots) return name;
  const parts = file.path.split("/");
  if (dots > parts.length) return;
  return [...parts.slice(0, -dots), name.slice(dots)].filter(Boolean).join(".");
}

function imports(
  statement: SyntaxNode,
  file: CallSource,
  text: (node: SyntaxNode) => string,
  scope: Scope,
  graph: CallIndex,
  reference: (binding: Binding, offset: number) => void,
) {
  const tokens = children(statement).filter(
    (n) => !["Comment", "(", ")"].includes(n.name),
  );
  const start = tokens.findIndex((n) => n.name === "import");
  const from = start > 0;
  const path = from
    ? importPath(file, tokens.slice(1, start).map(text).join(""))
    : undefined;
  for (let pos = start + 1; pos < tokens.length; ) {
    const first = tokens[pos];
    if (!first) break;
    if (first.name === "*") {
      graph.complete = false;
      return;
    }
    const parts = [text(first)];
    pos++;
    while (tokens[pos]?.name === "." && tokens[pos + 1]) {
      const part = tokens[pos + 1];
      if (part) parts.push(text(part));
      pos += 2;
    }
    const alias = tokens[pos]?.name === "as" ? tokens[pos + 1] : undefined;
    if (alias) pos += 2;
    pos++; // comma
    const name = text(first);
    const local = alias ? text(alias) : name;
    if (!from) {
      scope.bind(local, {
        kind: "module",
        path: alias ? parts.join(".") : name,
      });
    } else if (path !== undefined) {
      const binding: Binding = { kind: "import", path, name, alias: !!alias };
      scope.bind(local, binding);
      reference({ ...binding, alias: false }, first.from);
    } else scope.bind(local);
  }
}

function isCall(node: SyntaxNode) {
  let expression = node;
  while (expression.parent?.name === "ParenthesizedExpression")
    expression = expression.parent;
  return (
    expression.parent?.name === "CallExpression" &&
    expression.parent.from === expression.from
  );
}

// Lezer expects ungrouped with-items. Retry only recognized Python 3.10+
// grouped headers, preserving every token offset into the original file.
function ungroupWithHeaders(file: CallSource, tree: Tree) {
  const chars = file.text.split("");
  let changed = false;
  tree.iterate({
    enter(ref) {
      if (ref.name !== "WithStatement") return;
      const node = ref.node;
      const start = node.getChild("with")?.to;
      const end = node.getChild("Body")?.from;
      if (start === undefined || !end || !node.getChild("as")) return;
      const header = file.text.slice(start, end).trim();
      if (!header.startsWith("(") || !header.endsWith(")")) return;
      const open = file.text.indexOf("(", start);
      const close = file.text.lastIndexOf(")", end - 1);
      for (const comment of node.getChildren("Comment"))
        if (comment.to <= close) chars.fill(" ", comment.from, comment.to);
      for (let i = open; i < close; i++)
        if (chars[i] === "\n" || chars[i] === "\r") chars[i] = " ";
      chars[open] = chars[close] = " ";
      let last = close - 1;
      while (last > open && /\s/.test(chars[last] ?? "")) last--;
      if (chars[last] === ",") chars[last] = " ";
      changed = true;
    },
  });
  return changed ? chars.join("") : undefined;
}

export function indexPython(files: CallSource[], graph: CallIndex) {
  const modules = new Map<string, Scope | undefined>();
  const packages = new Set<string>();
  const pending: (() => void)[] = [];
  const register = (path: string, scope: Scope) => {
    if (modules.has(path)) graph.complete = false;
    modules.set(path, modules.has(path) ? undefined : scope);
    for (
      let end = path.indexOf(".");
      end >= 0;
      end = path.indexOf(".", end + 1)
    )
      packages.add(path.slice(0, end));
  };
  const member = (path: string, name: string): Binding | undefined => {
    if (modules.has(path) && !modules.get(path)) return;
    const names = modules.get(path)?.names;
    const binding = names?.get(name);
    // "from . import child" in __init__.py exposes the child module, not itself.
    if (
      names?.has(name) &&
      !(
        binding?.kind === "import" &&
        binding.path === path &&
        binding.name === name
      )
    )
      return binding;
    const child = path ? `${path}.${name}` : name;
    if (modules.has(child) || packages.has(child))
      return { kind: "module", path: child };
  };

  for (const { file, root, text } of parsedFiles(
    files,
    parser,
    graph,
    ungroupWithHeaders,
  )) {
    graph.check();
    const module = new Scope(undefined, null);
    const path = modulePath(file);
    register(path, module);
    if (path.startsWith("src.")) register(path.slice(4), module);

    const record = (
      binding: Binding | undefined,
      offset: number,
      scope: Scope,
      call: boolean,
      names: SyntaxNode[] = [],
      imported = false,
    ) => {
      let rename = true;
      let depth = 0;
      while (binding) {
        if (binding.kind === "import") {
          if (++depth > files.length) return;
          if (binding.alias) rename = false;
          binding = member(binding.path, binding.name);
          continue;
        }
        if (binding.kind === "function") {
          const target = binding.node;
          const direct = call && !names.length;
          if (direct) graph.call(file, offset, scope.owner, target);
          if (rename)
            graph.site(
              file,
              offset,
              target,
              imported ? "import" : direct ? "call" : "reference",
            );
          return;
        }
        const next = names.shift();
        if (!next) return;
        offset = next.from;
        rename = true;
        binding =
          binding.kind === "class"
            ? binding.scope.names.get(text(next))
            : member(binding.path, text(next));
      }
    };

    const visit = (node: SyntaxNode, scope: Scope) => {
      graph.check();
      if (node.name === "ImportStatement") {
        imports(node, file, text, scope, graph, (binding, offset) =>
          pending.push(() => record(binding, offset, scope, false, [], true)),
        );
        return;
      }
      if (node.name === "Decorator") {
        const [base, ...names] = node.getChildren("VariableName");
        if (base)
          pending.push(() =>
            record(scope.lookup(text(base)), base.from, scope, true, names),
          );
        const args = node.getChild("ArgList");
        if (args) visit(args, scope);
        return;
      }
      if (node.name === "VariableName") {
        if (
          node.parent?.name === "ArgList" &&
          node.nextSibling?.name === "AssignOp"
        )
          return;
        const name = text(node);
        const names: SyntaxNode[] = [];
        let expr = node;
        while (
          expr.parent?.name === "MemberExpression" &&
          expr.parent.from === expr.from
        ) {
          const prop = expr.parent.getChild("PropertyName");
          if (!prop) break;
          names.push(prop);
          expr = expr.parent;
        }
        const call = isCall(expr);
        pending.push(() =>
          record(scope.lookup(name), node.from, scope, call, names),
        );
        return;
      }
      const parts = children(node);
      if (
        node.name === "ClassDefinition" ||
        node.name === "FunctionDefinition" ||
        node.name === "LambdaExpression"
      ) {
        const name = node.getChild("VariableName");
        const klass = node.name === "ClassDefinition";
        const lambda = node.name === "LambdaExpression";
        const fn =
          !klass && !lambda && name
            ? graph.define(file, text(name), name.from)
            : undefined;
        const inner = new Scope(
          scope.isClass ? scope.parent : scope,
          fn,
          klass,
        );
        if (name && !lambda)
          scope.bind(
            text(name),
            klass
              ? { kind: "class", scope: inner }
              : fn
                ? { kind: "function", node: fn }
                : undefined,
          );
        let body = false;
        for (const part of parts) {
          if (part.name === "ParamList") {
            let first = true;
            for (const param of children(part)) {
              if (
                param.name === "VariableName" &&
                param.prevSibling?.name !== "AssignOp"
              ) {
                const label = text(param);
                const receiver =
                  first &&
                  scope.isClass &&
                  (label === "self" || label === "cls");
                inner.bind(
                  label,
                  receiver ? { kind: "class", scope } : undefined,
                );
                first = false;
              } else visit(param, scope);
            }
          } else if (part.name === "Body" || body) visit(part, inner);
          else if (lambda && part.name === ":") body = true;
          else if (part.from !== name?.from) visit(part, scope);
        }
        return;
      }
      // Only the first iterable of a comprehension runs in the outer scope.
      const outer = scope;
      let iterable: SyntaxNode | null | undefined;
      if (node.name !== "ForStatement" && node.getChild("for")) {
        iterable = node.getChild("in")?.nextSibling;
        while (iterable?.name === "Comment") iterable = iterable.nextSibling;
        scope = new Scope(scope.isClass ? scope.parent : scope, scope.owner);
      }
      const shadow = (target: SyntaxNode) => {
        if (target.name === "VariableName") scope.bind(text(target));
        else if (
          [
            "TupleExpression",
            "ArrayExpression",
            "ParenthesizedExpression",
            "StarredExpression",
          ].includes(target.name)
        )
          for (const part of children(target)) shadow(part);
      };
      if (
        node.name === "AssignStatement" ||
        node.name === "NamedExpression" ||
        node.name === "UpdateStatement"
      ) {
        const end = parts.findLastIndex((part) =>
          ["AssignOp", "UpdateOp", "TypeDef"].includes(part.name),
        );
        for (const part of parts.slice(0, end)) shadow(part);
      } else if (
        node.name === "CapturePattern" ||
        node.name === "DeleteStatement"
      ) {
        for (const part of parts) shadow(part);
      } else if (node.name === "ScopeStatement" && node.getChild("global")) {
        for (const part of node.getChildren("VariableName"))
          scope.globals.add(text(part));
      }
      let inTarget = false;
      for (const part of parts) {
        if (part.name === "for") inTarget = true;
        else if (part.name === "in") inTarget = false;
        else if (inTarget || part.prevSibling?.name === "as") shadow(part);
        visit(part, part.from === iterable?.from ? outer : scope);
      }
    };
    visit(root, module);
  }
  // Bind only after every file, lexical scope and import has been inventoried.
  for (const link of pending) {
    graph.check();
    link();
  }
}
