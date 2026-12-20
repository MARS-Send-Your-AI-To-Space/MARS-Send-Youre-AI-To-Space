import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_RENAME_SITES } from "@mars/contracts";
import { type GraphBinding, localCallGraph } from "../src";

const binding = (cwd: string): GraphBinding => ({
  cwd,
  task_id: "one",
  project_id: "project",
  owner_id: "owner",
  workspace_id: "workspace",
  revision: "r1",
  approvals: { read: true },
});
const anchored = test.skipIf(process.platform !== "linux");

async function index(files: Record<string, string>, link?: string) {
  const root = await mkdtemp(join(tmpdir(), "mars-local-calls-"));
  const cwd = join(root, "workspace");
  try {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(cwd, dirname(path)), { recursive: true });
      await writeFile(join(cwd, path), text);
    }
    if (link) {
      await writeFile(join(root, link), "def outside(): pass");
      await symlink(join(root, link), join(cwd, link));
    }
    const { artifact } = await localCallGraph(binding(cwd));
    const { nodes, edges, rename } = artifact;
    expect(JSON.stringify(artifact)).not.toContain(root);
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const calls = edges
      .map(
        (edge) =>
          `${byId.get(edge.source)?.label} → ${byId.get(edge.target)?.label} @ ${edge.source_file}:${edge.source_location}`,
      )
      .sort();
    const sites = (path: string, label: string) => {
      const symbol = nodes.find(
        (node) => node.source_file === path && node.label === label,
      );
      if (!symbol) throw new Error("Expected function");
      return rename.sites
        .filter((site) => site.target === symbol.id)
        .map((site) => {
          const file = rename.files[site.file] ?? "";
          const token = files[file]
            ?.split(/\r?\n/)
            [site.line - 1]?.slice(
              site.column - 1,
              site.column - 1 + label.length,
            );
          expect(token).toBe(label);
          return `${file}:${site.line}:${site.column} ${site.kind}`;
        })
        .sort();
    };
    return { artifact, calls, sites };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("multilingual indexing requires read approval before touching disk", async () => {
  await expect(
    localCallGraph({ ...binding("/missing"), approvals: { read: false } }),
  ).rejects.toThrow("Read approval");
});

anchored(
  "Python resolves package imports, aliases and every changed token, separately from callers",
  async () => {
    const { artifact, calls, sites } = await index({
      "pkg/core.py": [
        "def save(n):",
        "    if n: return save(n-1)",
        "    return 'save()' # save()",
        "def pass_it(): return save",
      ].join("\r\n"),
      "pkg/__init__.py": "from .core import save",
      "pkg/client.py": [
        "from .core import (save as write,)",
        "from . import core",
        "async def run():",
        "    write(1); core.save(2); core.save(3)",
        "    return write",
      ].join("\n"),
      "entry.py": [
        "from pkg import save",
        "from pkg.client import run",
        "import pkg.core as api",
        "def launch():",
        "    run()",
        "    api.save(1)",
        "    return save(2)",
        "launch()",
      ].join("\n"),
      "unrelated.py": "def save(): pass\ndef other(): save()",
    });
    expect(artifact).toMatchObject({
      complete: true,
      python_files: 5,
      typescript_files: 0,
    });
    expect(calls).toEqual([
      "entry.py → launch @ entry.py:8",
      "launch → run @ entry.py:5",
      "launch → save @ entry.py:6",
      "other → save @ unrelated.py:2",
      "run → save @ pkg/client.py:4",
    ]);
    expect(sites("pkg/core.py", "save")).toEqual([
      "entry.py:1:17 import",
      "entry.py:6:9 call",
      "entry.py:7:12 call",
      "pkg/__init__.py:1:19 import",
      "pkg/client.py:1:20 import",
      "pkg/client.py:4:20 call",
      "pkg/client.py:4:34 call",
      "pkg/core.py:1:5 definition",
      "pkg/core.py:2:18 call",
      "pkg/core.py:4:23 reference",
    ]);
  },
);

anchored(
  "Python src packages, decorators and the first comprehension iterable use their defining scope",
  async () => {
    const { calls, sites } = await index({
      "src/pkg/__init__.py": "from . import helpers",
      "src/pkg/helpers.py":
        "def trace(func): return func\ndef values(): return []",
      "src/pkg/use.py":
        "from . import helpers\n@helpers.trace\ndef start(): return helpers.values()",
      "test_use.py": [
        "from pkg.helpers import values",
        "from pkg.use import start",
        "def run():",
        "    start()",
        "    return [values() for values in values()]",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "run → start @ test_use.py:4",
      "run → values @ test_use.py:5",
      "start → values @ src/pkg/use.py:3",
      "use.py → trace @ src/pkg/use.py:2",
    ]);
    expect(sites("src/pkg/helpers.py", "values")).toEqual([
      "src/pkg/helpers.py:2:5 definition",
      "src/pkg/use.py:3:29 call",
      "test_use.py:1:25 import",
      "test_use.py:5:36 call",
    ]);
  },
);

anchored(
  "parenthesized Python context managers preserve source offsets and alias shadowing",
  async () => {
    const { artifact, calls, sites } = await index({
      "manage.py": [
        "def open_file(): pass",
        "def action(): pass",
        "def local(): pass",
        "def run():",
        "    with (",
        "        open_file() as local, # local() is not a function",
        "        open_file() as second,",
        "    ):",
        "        local(); action()",
        "async def more():",
        "    async with (open_file() as first, open_file() as other): action()",
        "def unrelated(): action()",
      ].join("\r\n"),
    });
    expect(artifact.complete).toBe(true);
    expect(calls).toEqual([
      "more → action @ manage.py:11",
      "more → open_file @ manage.py:11",
      "run → action @ manage.py:9",
      "run → open_file @ manage.py:6",
      "unrelated → action @ manage.py:12",
    ]);
    expect(sites("manage.py", "open_file")).toEqual([
      "manage.py:11:17 call",
      "manage.py:11:39 call",
      "manage.py:1:5 definition",
      "manage.py:6:9 call",
      "manage.py:7:9 call",
    ]);
    const invalid = await index({
      "bad.py": "with (file() as a, file() as b): pass\ndef broken(:",
    });
    expect(invalid.artifact.complete).toBe(false);
    expect(invalid.artifact.nodes).toEqual([]);
  },
);

anchored(
  "global writes break the old binding but read-only global declarations still resolve",
  async () => {
    const { calls, sites } = await index({
      "store.py": [
        "def save(): pass",
        "def replace():",
        "    global save",
        "    save = lambda: 42",
        "    save()",
        "def read():",
        "    global save",
        "    save()",
      ].join("\n"),
    });
    expect(calls).toEqual(["read → save @ store.py:8"]);
    expect(sites("store.py", "save")).toEqual([
      "store.py:1:5 definition",
      "store.py:7:12 reference",
      "store.py:8:5 call",
    ]);
  },
);

anchored(
  "Python lexical scopes, class receivers and nested functions do not link shadowed or dynamic names",
  async () => {
    const { calls, sites } = await index({
      "code.py": [
        "def work(): return 1",
        "def wrap():",
        "    def nested(): return work()",
        "    return nested()",
        "def parameter(work): return work()",
        "def local():",
        "    work = lambda: 42",
        "    return work()",
        "def skip(obj):",
        "    obj.work(); log(work=42)",
        "    return [work() for work in obj]",
        "class Runner:",
        "    def work(self): return wrap()",
        "    def go(self): return self.work()",
        "def unbound(obj): return obj.go()",
        "def keyword_only(*, work=None): return work()",
        "def with_default(x=work): return x()",
        "def nested_scope():",
        "    def work(): pass",
        "    work()",
        "def string(): return '''work()'''",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "go → work @ code.py:14",
      "nested → work @ code.py:3",
      "nested_scope → work @ code.py:20",
      "work → wrap @ code.py:13",
      "wrap → nested @ code.py:4",
    ]);
    expect(sites("code.py", "work")).toEqual([
      "code.py:17:20 reference",
      "code.py:1:5 definition",
      "code.py:3:26 call",
    ]);
  },
);

anchored(
  "TypeScript and JavaScript share checker identities, preserving explicit aliases and repeated references",
  async () => {
    const { artifact, calls, sites } = await index({
      "api.ts":
        "export function save(): void;\nexport function save() { save() }",
      "barrel.ts": 'export {save} from "./api";',
      "app.jsx": [
        'import {save} from "./barrel";',
        "const render = () => { save(); save(); return <div/>; };",
        "const options = {save};",
        "const callback = save;",
        "function skip(save) { save() }",
        "function nested(){ [1].map(() => save()); }",
        'const str = "save()"; // save()',
      ].join("\n"),
      "client.mjs":
        'import {save as write} from "./api";\nexport function run(){write()}',
      "user.ts":
        'import * as api from "./api";\nexport function check(){api.save()}',
      "clean.cjs": "function clean(){}; module.exports={clean};",
      "other.cjs":
        'const {clean} = require("./clean.cjs"); function client(){clean()}',
      "noisy.js": "function save(){}; function local(){save()}",
    });
    expect(artifact).toMatchObject({
      complete: true,
      javascript_files: 5,
      typescript_files: 3,
    });
    expect(calls).toEqual([
      "check → save @ user.ts:2",
      "client → clean @ other.cjs:1",
      "local → save @ noisy.js:1",
      "render → save @ app.jsx:2",
      "run → save @ client.mjs:2",
    ]);
    expect(sites("api.ts", "save")).toEqual([
      "api.ts:1:17 definition",
      "api.ts:2:17 definition",
      "api.ts:2:26 call",
      "app.jsx:1:9 import",
      "app.jsx:2:24 call",
      "app.jsx:2:32 call",
      "app.jsx:3:18 shorthand",
      "app.jsx:4:18 reference",
      "app.jsx:6:34 call",
      "barrel.ts:1:9 export",
      "client.mjs:1:9 import",
      "user.ts:2:29 call",
    ]);
  },
);

anchored(
  "bare JSX tags carry rename constraints across files; namespace properties stay ordinary calls",
  async () => {
    const { calls, sites } = await index({
      "card.ts": "export function Card(){return null}",
      "use.jsx": [
        'import {Card} from "./card";',
        'import * as ui from "./card";',
        "function Show(){return <Card><Card /></Card>}",
        "function Namespaced(){return <ui.Card />}",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "Namespaced → Card @ use.jsx:4",
      "Show → Card @ use.jsx:3",
    ]);
    expect(sites("card.ts", "Card")).toEqual([
      "card.ts:1:17 definition",
      "use.jsx:1:9 import",
      "use.jsx:3:25 jsx",
      "use.jsx:3:31 jsx",
      "use.jsx:3:40 jsx",
      "use.jsx:4:34 call",
    ]);
  },
);

anchored(
  "Go resolves same-package calls, not fields, parameters, shadowing declarations or unrelated directories",
  async () => {
    const { artifact, calls, sites } = await index({
      "lib.go": "package p\nfunc Run() int { return 1 }",
      "use.go": [
        "package p",
        "func Call() int { return 1 + Run() + Run() }",
        "func Wrapped(){ defer Call() }",
        "func WithParam(Run func()){ Run() }",
        "func Scope(){",
        "  if Run := Run(); Run > 1 { println(Run) }",
        "  Run()",
        "  Run := func(){}",
        "  Run()",
        "}",
        "func Field(){ obj.Run(); /* Run() */ }",
        "var ref = Run",
      ].join("\n"),
      "other.go": "package p_test\nfunc TestRun(){Run()}",
      "sub/lib.go": "package p\nfunc Run(){}\nfunc Local(){Run()}",
    });
    expect(artifact).toMatchObject({ complete: true, go_files: 4 });
    expect(calls).toEqual([
      "Call → Run @ use.go:2",
      "Local → Run @ sub/lib.go:3",
      "Scope → Run @ use.go:6",
      "Wrapped → Call @ use.go:3",
    ]);
    expect(sites("lib.go", "Run")).toEqual([
      "lib.go:2:6 definition",
      "use.go:12:11 reference",
      "use.go:2:30 call",
      "use.go:2:38 call",
      "use.go:6:13 call",
      "use.go:7:3 call",
    ]);
  },
);

anchored(
  "Go init blocks are distinct callers but not renameable package identifiers",
  async () => {
    const { artifact, calls, sites } = await index({
      "init.go": [
        "package p",
        "func init(){ setup() }",
        "func init(){ setup() }",
        "func setup(){}",
      ].join("\n"),
    });
    expect(artifact.complete).toBe(true);
    expect(calls).toEqual([
      "init → setup @ init.go:2",
      "init → setup @ init.go:3",
    ]);
    expect(sites("init.go", "init")).toEqual([]);
    expect(sites("init.go", "setup")).toEqual([
      "init.go:2:14 call",
      "init.go:3:14 call",
      "init.go:4:6 definition",
    ]);
  },
);

anchored(
  "Go type switches bind each case separately and restore the original parameter",
  async () => {
    const { calls, sites } = await index({
      "service.go":
        "package p\ntype Service struct{}\nfunc (s Service) Run(){}",
      "writer.go": "package p\ntype Writer struct{}\nfunc (w Writer) Run(){}",
      "use.go": [
        "package p",
        "func Apply(s Service, u interface{ Run() }){",
        " switch s := u.(type) {",
        " case (Writer): s.Run()",
        " case (*(Service)): s.Run()",
        " case Service, *Writer: s.Run()",
        " default: s.Run()",
        " }",
        " s.Run()",
        "}",
        "func Bare(u any){",
        " switch s := u.(type) {",
        " case Writer: s.Run()",
        " case *Service: s.Run()",
        " }",
        "}",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "Apply → Run @ use.go:4",
      "Apply → Run @ use.go:5",
      "Bare → Run @ use.go:13",
      "Bare → Run @ use.go:14",
    ]);
    expect(sites("service.go", "Run")).toEqual([
      "service.go:3:18 definition",
      "use.go:14:19 call",
      "use.go:5:23 call",
      "use.go:9:4 call",
    ]);
    expect(sites("writer.go", "Run")).toEqual([
      "use.go:13:17 call",
      "use.go:4:19 call",
      "writer.go:3:17 definition",
    ]);
  },
);

anchored(
  "Go package types declared before parameters in the same file are not shadowed",
  async () => {
    const { calls, sites } = await index({
      "report.go": [
        "package report",
        "type Report struct{}",
        "func (r Report) FormatReport(){}",
        "func PublishReport(r Report){ r.FormatReport() }",
        "func (r *Report) Print(){ r.FormatReport() }",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "Print → FormatReport @ report.go:5",
      "PublishReport → FormatReport @ report.go:4",
    ]);
    expect(sites("report.go", "FormatReport")).toEqual([
      "report.go:3:17 definition",
      "report.go:4:33 call",
      "report.go:5:29 call",
    ]);
  },
);

anchored(
  "Go generic receiver type parameters shadow unrelated package types",
  async () => {
    const { calls, sites } = await index({
      "service.go":
        "package p\ntype Service struct{}\nfunc (s Service) Run(){}",
      "box.go": [
        "package p",
        "type Box[T interface{ Run() }] struct{}",
        "func (b Box[Service]) Apply(s Service){ s.Run(); b.Close() }",
        "func (b *Box[Service]) Flush(s Service){ s.Run(); b.Close() }",
        "func (b Box[T]) Close(){}",
        "func (b Box[T]) Concrete(s Service){ s.Run() }",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "Apply → Close @ box.go:3",
      "Concrete → Run @ box.go:6",
      "Flush → Close @ box.go:4",
    ]);
    expect(sites("service.go", "Run")).toEqual([
      "box.go:6:40 call",
      "service.go:3:18 definition",
    ]);
  },
);

anchored(
  "Go concrete value and pointer parameters resolve local methods but unrelated types do not",
  async () => {
    const { calls, sites } = await index({
      "service.go":
        "package p\ntype Service struct{}\nfunc (s Service) Run(){}",
      "use.go": [
        "package p",
        "func Value(a, b Service){ a.Run(); b.Run() }",
        "func Pointer(s *Service){ s.Run() }",
        "func Other(s external.Service){ s.Run() }",
        "func Generic[Service any](s Service){ s.Run() }",
        "func Dynamic(s any){ s.Run() }",
        "func Nested(s Service){ if s := other(); s != nil { s.Run() } }",
      ].join("\n"),
    });
    expect(calls).toEqual([
      "Pointer → Run @ use.go:3",
      "Value → Run @ use.go:2",
    ]);
    expect(sites("service.go", "Run")).toEqual([
      "service.go:3:18 definition",
      "use.go:2:29 call",
      "use.go:2:38 call",
      "use.go:3:29 call",
    ]);
  },
);

anchored(
  "Go calls from methods resolve by receiver type, not selector spelling",
  async () => {
    const { calls, sites } = await index({
      "writer.go":
        "package store\ntype Writer struct{}\nfunc (w Writer) Save(){ commit() }",
      "run.go": [
        "package store",
        "func commit(){}",
        "func Save(){}",
        "func (w *Writer) Run(){",
        "  defer w.Save()",
        "  if w := other(); w != nil { w.Save() }",
        "  f := w.Save",
        "  f()",
        "}",
        "func Unrelated(w any){ w.Save() }",
      ].join("\n"),
      "another.go":
        "package store\ntype Another struct{}\nfunc (a Another) Save(){}",
    });
    expect(calls).toEqual([
      "Run → Save @ run.go:5",
      "Save → commit @ writer.go:3",
    ]);
    expect(sites("writer.go", "Save")).toEqual([
      "run.go:5:11 call",
      "run.go:7:10 reference",
      "writer.go:3:17 definition",
    ]);
  },
);

anchored(
  "mixed index isolates languages and retains inventory exclusions, even in rename-only files",
  async () => {
    const { artifact, calls } = await index(
      {
        "visible.py": "def work(): pass\ndef start(): work()",
        "client.js": "function start(){ work() }",
        "main.go": "package main\nfunc work(){}",
        ".gitignore": "private.py\n",
        "private.py": "def hidden(): pass",
        "vendor/secret.go": "package main\nfunc hidden(){}",
        "generated.py": "# @generated\ndef hidden(): pass",
        "node_modules/m.js": "function hidden(){}",
        ".mars/c.py": "def hidden(): pass",
        "out/r.ts": "function hidden(){}",
        "types.d.ts": "export declare function hidden():void;",
        "bundle.min.js": "function hidden(){}",
      },
      "outside.py",
    );
    expect(artifact).toMatchObject({
      complete: true,
      python_files: 1,
      go_files: 1,
      typescript_files: 0,
      javascript_files: 1,
    });
    expect(calls).toEqual(["start → work @ visible.py:2"]);
    expect(JSON.stringify(artifact)).not.toMatch(
      /outside|hidden|private\.py|def work/,
    );
  },
);

anchored(
  "parse recovery and site limits are partial, never fabricated links or unbounded responses",
  async () => {
    const invalid = await index({
      "bad.py": "def bad(:\n    foo()",
      "good.py": "def foo(): pass",
    });
    expect(invalid.artifact.complete).toBe(false);
    expect(invalid.artifact.nodes.map((node) => node.label)).toEqual(["foo"]);
    const { artifact, calls } = await index({
      "many.py":
        "def lookup(): pass\ndef caller():\n" +
        "    lookup()\n".repeat(MAX_RENAME_SITES),
    });
    expect(artifact.complete).toBe(false);
    expect(artifact.rename.sites).toHaveLength(MAX_RENAME_SITES);
    expect(calls).toEqual(["caller → lookup @ many.py:3"]);
  },
);
