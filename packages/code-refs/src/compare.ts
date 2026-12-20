import type { ReferenceComparison } from "@mars/contracts";
import type { GitResult } from "./git";
import { gitFailure } from "./git-probe";
import { validateLocatorPath } from "./path-rules";
import {
  COMMIT_SHA_PATTERN,
  type Locator,
  type ResolvedReference,
} from "./schemas";

export type GitRead = (
  args: string[],
  maxOutputBytes: number,
) => Promise<GitResult>;
type TextBlob = { state: "ok"; blob_sha: string; lines: string[] };
export type BlobRead = TextBlob | Exclude<ResolvedReference, { state: "ok" }>;

// Match complete lines, not substrings. A duplicate in either revision needs
// unique surrounding context; never pick the first occurrence arbitrarily.
function locateRange(
  before: string[],
  after: string[],
  start: number,
  end: number,
): number | "changed" | "ambiguous" {
  if (!after.length) return "changed";
  const original = `\n${before.join("\n")}\n`;
  const current = `\n${after.join("\n")}\n`;
  for (let context = 0; context <= 3; context++) {
    const from = Math.max(0, start - 1 - context);
    const needle = `\n${before.slice(from, end + context).join("\n")}\n`;
    const index = current.indexOf(needle);
    if (index < 0) return context ? "ambiguous" : "changed";
    if (
      current.indexOf(needle, index + 1) !== -1 ||
      original.indexOf(needle, original.indexOf(needle) + 1) !== -1
    )
      continue;
    let line = start - from;
    for (let i = 0; i < index; i++) if (current[i] === "\n") line++;
    return line;
  }
  return "ambiguous";
}

async function renamedPath(run: GitRead, locator: Locator, head: string) {
  // Pathspecs would hide the destination. Only consult Git's rename pairs
  // when the old path is gone; cap both inexact rename work and output.
  const diff = await run(
    [
      "diff-tree",
      "-r",
      "-z",
      "--no-commit-id",
      "--name-status",
      "--no-ext-diff",
      "--no-textconv",
      "--diff-filter=R",
      "-M",
      "-l256",
      locator.commit_sha,
      head,
      "--",
    ],
    1024 * 1024,
  );
  if (gitFailure(diff) || diff.exit_code !== 0) return undefined;
  const fields = new TextDecoder("utf-8", { fatal: true })
    .decode(diff.stdout)
    .split("\0");
  for (let i = 0; i < fields.length - 1; i += 3) {
    if (!/^R\d+$/.test(fields[i] ?? "")) return undefined;
    if (fields[i + 1] !== locator.path) continue;
    const path = fields[i + 2];
    return path && validateLocatorPath(path).ok ? path : undefined;
  }
  return null;
}

/** HEAD is sampled once; every subsequent read uses that exact commit. */
export async function compareToHead(
  locator: Locator,
  pinned: TextBlob,
  run: GitRead,
  readBlob: (sha: string, path: string) => Promise<BlobRead>,
): Promise<ReferenceComparison> {
  const unavailable = { state: "unavailable" } as const;
  try {
    const head = await run(
      ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      64,
    );
    if (gitFailure(head) || head.exit_code !== 0) return unavailable;
    const head_sha = new TextDecoder().decode(head.stdout).trim();
    if (!COMMIT_SHA_PATTERN.test(head_sha)) return unavailable;
    let path = locator.path;
    let current =
      head_sha === locator.commit_sha ? pinned : await readBlob(head_sha, path);
    if (current.state === "unavailable") {
      const renamed = await renamedPath(run, locator, head_sha);
      if (renamed === null) return { state: "missing", head_sha };
      if (!renamed) return unavailable;
      path = renamed;
      current = await readBlob(head_sha, path);
    }
    if (current.state !== "ok") return unavailable;
    let { line_start, line_end } = locator;
    if (pinned.blob_sha !== current.blob_sha) {
      if (line_start === null || line_end === null)
        return { state: "changed", head_sha, path };
      const match = locateRange(
        pinned.lines,
        current.lines,
        line_start,
        line_end,
      );
      if (typeof match !== "number") return { state: match, head_sha, path };
      line_end += match - line_start;
      line_start = match;
    }
    return {
      state:
        path === locator.path && line_start === locator.line_start
          ? "unchanged"
          : "moved",
      head_sha,
      path,
      line_start,
      line_end,
    };
  } catch {
    // Comparison is best effort. Never discard a valid pinned preview.
    return unavailable;
  }
}
