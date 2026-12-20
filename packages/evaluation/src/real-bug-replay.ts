import type { MarsEditFormat } from "@mars/execution";
import type { RealBugTask } from "./real-bug-suite";

export type SourceChange = { path: string; before: string; after: string };

export const replaySettings = {
  provider: {
    model: "scripted-gold-replay",
    baseUrl: "https://replay.invalid/v1",
    keyEnv: "REPLAY_KEY",
  },
  env: { REPLAY_KEY: "offline-fixture" },
  budget: {
    max_tokens: 200_000,
    max_usd: 0,
    max_duration_ms: 30_000,
    max_depth: 0,
    max_concurrency: 1,
  },
  contextWindow: 65536,
  seed: 42,
  pricing: { free: true },
};

export function editRegion({ before, after }: SourceChange) {
  if (before === after) throw new Error("Replay change has identical source");
  const left = before.split("\n");
  const right = after.split("\n");
  if (left.at(-1) === "") left.pop();
  if (right.at(-1) === "") right.pop();
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let end = left.length;
  let targetEnd = right.length;
  while (
    end > start &&
    targetEnd > start &&
    left[end - 1] === right[targetEnd - 1]
  ) {
    end--;
    targetEnd--;
  }
  // Include adjacent context, expanding if necessary so exact-text matches
  // are unique. Uniqueness is judged by raw substring occurrence: an empty
  // first line is line-unique yet matches at every newline boundary when the
  // replace driver searches the file text.
  const text = left.join("\n");
  for (;;) {
    if (start > 0) start--;
    if (end < left.length) {
      end++;
      targetEnd++;
    }
    const needle = left.slice(start, end).join("\n");
    let occurrences = 0;
    for (let at = -1; ; ) {
      at = text.indexOf(needle, at + 1);
      if (at < 0) break;
      occurrences++;
    }
    if (occurrences === 1) break;
    if (start === 0 && end === left.length)
      throw new Error("No unique replay region");
  }
  return {
    start,
    end,
    oldLines: left.slice(start, end),
    newLines: right.slice(start, targetEnd),
  };
}

function response(delta: Record<string, unknown>, reason = "stop") {
  const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(
    [
      frame({ choices: [{ delta, finish_reason: null }] }),
      frame({
        choices: [{ delta: {}, finish_reason: reason }],
        usage: { prompt_tokens: 500, completion_tokens: 100 },
      }),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Stage = "tool_use" | "context" | "edits" | "verification";
type Evidence = { path: string; stage: Stage; status: "passed" | "failed" };

function smokeCommand(language: RealBugTask["language"], path: string) {
  switch (language) {
    case "python":
      return [
        "python3",
        "-B",
        "-c",
        "import importlib, sys; importlib.import_module(sys.argv[1])",
        path.replace(/\.py$/, "").replaceAll("/", "."),
      ];
    case "javascript":
      return ["node", "--jitless", "-e", "require('./underscore.js')"];
    case "c":
      return ["gcc", "-std=c99", "-fsyntax-only", "cJSON.c"];
    case "perl":
      return ["perl", "-Ilib", "-MYAML::Tiny", "-e", "1"];
  }
}

export function createRealBugReplay(
  format: MarsEditFormat,
  changes: SourceChange[],
  explicitRoot: boolean,
  language: RealBugTask["language"],
) {
  if (!changes.length) throw new Error("Replay requires a source change");
  const evidence: Evidence[] = [];
  const edits = changes.map((change) => ({ ...change, ...editRegion(change) }));
  let turn = 0;
  let index = 0;
  let state: "search" | "read" | "edit" | "execute" | "done" = "search";
  const call = (name: string, args: object) =>
    response(
      {
        tool_calls: [
          {
            index: 0,
            id: `call_${++turn}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      "tool_calls",
    );
  const stage = (path: string, stage: Stage, passed: boolean) => {
    evidence.push({ path, stage, status: passed ? "passed" : "failed" });
    return passed;
  };
  const fetch = async (_url: string, init?: RequestInit): Promise<Response> => {
    const tool = (
      JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string; tool_call_id?: string }[];
      }
    ).messages.findLast((message) => message.role === "tool");
    const text = tool?.content ?? "";
    const target = edits[index];
    if (!target) throw new Error("Replay advanced past the source changes");
    const { path, start, end, oldLines, newLines } = target;
    const stop = () =>
      response({ content: "Replay stopped at the first failed stage." });
    if (state === "search") {
      state = "read";
      return call("mars_grep", {
        pattern:
          oldLines.find((line) => /^\s*(?:def |class )/.test(line))?.trim() ??
          oldLines.find((line) => line.trim())?.trim(),
        literal: true,
        ...(explicitRoot ? { path: "." } : {}),
        glob: path.split("/").at(-1),
        max_matches: 20,
      });
    }
    if (!stage(path, "tool_use", tool?.tool_call_id === `call_${turn}`))
      return stop();
    if (state === "read") {
      if (!stage(path, "context", text.includes(`${path}:`))) return stop();
      state = "edit";
      return call("mars_read", { path, offset: start + 1, limit: end - start });
    }
    if (state === "edit") {
      const rows = text.split("\n");
      const anchor = (line: number) =>
        rows.find((row) => row.startsWith(`${line}:`))?.split("|", 1)[0];
      const first = anchor(start + 1);
      const last = anchor(end);
      const source =
        format === "hashline"
          ? rows
              .slice(1, oldLines.length + 1)
              .map((line) => line.slice(line.indexOf("|") + 1))
          : rows.slice(1, oldLines.length + 1);
      if (
        !stage(
          path,
          "context",
          source.join("\n") === oldLines.join("\n") &&
            (format !== "hashline" || Boolean(first && last)),
        )
      )
        return stop();
      state = "execute";
      if (format === "hashline")
        return call("mars_edit", {
          path,
          edits: [
            {
              op: "replace",
              anchor: first,
              ...(first !== last ? { end: last } : {}),
              content:
                newLines.join("\n") + (newLines.at(-1) === "" ? "\n" : ""),
            },
          ],
        });
      if (format === "replace")
        return call("mars_replace", {
          path,
          old: oldLines.join("\n"),
          new: newLines.join("\n"),
        });
      return call("mars_apply_patch", {
        patch: [
          "*** Begin Patch",
          `*** Update File: ${path}`,
          "@@",
          ...oldLines.map((line) => `-${line}`),
          ...newLines.map((line) => `+${line}`),
          "*** End Patch",
        ].join("\n"),
      });
    }
    if (state === "execute") {
      if (!stage(path, "edits", /^(?:Applied |Replaced |Success\.)/.test(text)))
        return stop();
      state = "done";
      return call("mars_execute", {
        argv: smokeCommand(language, path),
      });
    }
    if (!stage(path, "verification", text.includes('"exit_code":0')))
      return stop();
    if (++index < edits.length) {
      state = "search";
      return fetch(_url, init);
    }
    return response({
      content: "The scripted upstream edit and smoke check completed.",
    });
  };
  return { fetch, evidence };
}
