import { z } from "zod";

/** A single edit in zero-based, half-open coordinates of the common baseline. */
export const WorkspaceChangeSchema = z
  .object({
    path: z.string().min(1).max(4096),
    kind: z.enum(["added", "deleted", "modified", "mode", "binary"]),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    before: z.string(),
    after: z.string(),
    executable: z.boolean().optional(),
  })
  .strict();
export type WorkspaceChange = z.infer<typeof WorkspaceChangeSchema>;

export const MAX_COMBINED_FILES = 64;
export const MAX_COMBINED_CHANGES = 512;

/** Shared by the picker and host. Only the host can supply the actual edits. */
export function planChanges(selected: readonly WorkspaceChange[]) {
  const files = new Map<string, WorkspaceChange[]>();
  const conflicting = new Set<WorkspaceChange>();
  const duplicates = new Map<WorkspaceChange, WorkspaceChange>();
  for (const change of selected) {
    const { path } = change;
    const edits = files.get(path) ?? [];
    if (change.kind === "binary") conflicting.add(change);
    const duplicate = edits.find((other) => sameEdit(change, other));
    if (duplicate) {
      duplicates.set(change, duplicate);
      continue;
    }
    for (const other of edits) {
      if (!overlaps(change, other)) continue;
      conflicting.add(other);
      conflicting.add(change);
    }
    edits.push(change);
    files.set(path, edits);
  }
  for (const [path, edits] of files) {
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      const parent = files.get(path.slice(0, i));
      if (
        !parent ||
        parent[0]?.kind === "deleted" ||
        edits[0]?.kind === "deleted"
      )
        continue;
      for (const change of [...parent, ...edits]) conflicting.add(change);
    }
  }
  for (const [duplicate, original] of duplicates) {
    if (conflicting.has(original)) conflicting.add(duplicate);
  }
  const conflicts = new Set([...conflicting].map((edit) => edit.path));
  return { files, conflicts, conflicting };
}

function sameEdit(a: WorkspaceChange, b: WorkspaceChange) {
  return (
    a.kind === b.kind &&
    a.start === b.start &&
    a.end === b.end &&
    a.executable === b.executable &&
    a.before === b.before &&
    a.after === b.after
  );
}

function overlaps(a: WorkspaceChange, b: WorkspaceChange) {
  if (a.kind === "mode" || b.kind === "mode")
    return a.kind !== "modified" && b.kind !== "modified";
  if (a.kind !== "modified" || b.kind !== "modified") return true;
  const [left, right] = a.start < b.start ? [a, b] : [b, a];
  if (left.start === right.start)
    return (left.start === left.end) === (right.start === right.end);
  if (left.end > right.start) return true;
  // An append cannot follow an edit removing the final line break.
  return (
    left.end === right.start && left.after !== "" && !left.after.endsWith("\n")
  );
}
