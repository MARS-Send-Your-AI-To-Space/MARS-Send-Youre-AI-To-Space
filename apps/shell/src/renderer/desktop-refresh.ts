// Bridge results are acyclic plain records and dense arrays. Compare in place
// rather than allocating two JSON strings containing every chat and task.
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key in left)
    if (
      Object.hasOwn(left, key) &&
      (!Object.hasOwn(right, key) || !sameData(left[key], right[key]))
    )
      return false;
  for (const key in right)
    if (Object.hasOwn(right, key) && !Object.hasOwn(left, key)) return false;
  return true;
}

export const POLL_MS = 5_000;
const IDLE_TICKS = 30_000 / POLL_MS;

export function desktopPolling(doc: Document, resume: () => void) {
  let remaining = 0;
  const wake = () => {
    remaining = 0;
  };
  const visibility = () => {
    wake();
    if (!doc.hidden) resume();
  };
  doc.addEventListener("visibilitychange", visibility);
  doc.addEventListener("click", wake, true);
  doc.addEventListener("keydown", wake, true);
  return {
    tick(active: boolean) {
      if (doc.hidden) return false;
      if (remaining > 0) remaining--;
      return active || remaining === 0;
    },
    finished(stayActive: boolean) {
      remaining = stayActive ? 0 : IDLE_TICKS;
    },
    dispose() {
      doc.removeEventListener("visibilitychange", visibility);
      doc.removeEventListener("click", wake, true);
      doc.removeEventListener("keydown", wake, true);
    },
  };
}
