/**
 * Secure local state for Bases host and worker (B1/B2).
 *
 * - Directories are created `0700`, files are written `0600`.
 * - Symlinked paths are refused on read, write and append.
 * - Writes are atomic (temp file + rename in the same directory).
 * - Audit logs are JSONL with plain summaries only, bounded in size; they
 *   never hold join keys, private keys, tokens, env values or file bodies.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { addAudit, BasePairingError, sanitizeAudit } from "./pairing";
import type { BaseAuditEntry } from "./types";

export const SECURE_DIR_MODE = 0o700;
export const SECURE_FILE_MODE = 0o600;
export const MAX_AUDIT_FILE_BYTES = 1024 * 1024;

export type StateStoreErrorCode =
  | "symlink_denied"
  | "not_secure_file"
  | "invalid_state"
  | "write_failed";

const STATE_ERROR_MESSAGES: Record<StateStoreErrorCode, string> = {
  symlink_denied:
    "The local state path contains a symbolic link. Refusing to continue.",
  not_secure_file: "The local state path is not a regular file.",
  invalid_state: "The local state file is not valid.",
  write_failed: "The local state could not be saved.",
};

export class StateStoreError extends Error {
  constructor(readonly code: StateStoreErrorCode) {
    super(STATE_ERROR_MESSAGES[code]);
    this.name = "StateStoreError";
  }
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

/** Refuse any symlink component from the filesystem root down to `path`. */
export function assertNoSymlinkSegments(path: string): void {
  if (!isAbsolute(path)) throw new StateStoreError("invalid_state");
  const parts = normalize(path).split(sep).filter(Boolean);
  let current: string = sep;
  for (const part of parts) {
    current = join(current, part);
    const stats = lstatOrNull(current);
    if (!stats) return;
    if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
  }
}

/**
 * Create `dir` (and missing parents) with `0700`. Refuses a symlinked path or
 * an existing non-directory. Enforces `0700` on the final directory.
 */
export function ensureSecureDirectory(dir: string): string {
  if (!isAbsolute(dir)) throw new StateStoreError("invalid_state");
  const normalized = normalize(dir);
  assertNoSymlinkSegments(normalized);
  const stats = lstatOrNull(normalized);
  if (stats) {
    if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
    if (!stats.isDirectory()) throw new StateStoreError("not_secure_file");
    try {
      chmodSync(normalized, SECURE_DIR_MODE);
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
    return normalized;
  }
  mkdirSync(normalized, { recursive: true, mode: SECURE_DIR_MODE });
  try {
    chmodSync(normalized, SECURE_DIR_MODE);
  } catch {
    // Best effort.
  }
  return normalized;
}

/** Read a regular file, refusing symlinks anywhere in the path. */
export function readSecureFile(
  path: string,
  maxBytes = 4 * 1024 * 1024,
): string {
  if (!isAbsolute(path)) throw new StateStoreError("invalid_state");
  assertNoSymlinkSegments(path);
  const stats = lstatOrNull(path);
  if (!stats) throw new StateStoreError("not_secure_file");
  if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
  if (!stats.isFile()) throw new StateStoreError("not_secure_file");
  if (stats.size > maxBytes) throw new StateStoreError("invalid_state");
  return readFileSync(path, "utf8");
}

export function readSecureFileIfExists(path: string): string | null {
  if (!isAbsolute(path)) throw new StateStoreError("invalid_state");
  assertNoSymlinkSegments(path);
  const stats = lstatOrNull(path);
  if (!stats) return null;
  if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
  if (!stats.isFile()) throw new StateStoreError("not_secure_file");
  return readFileSync(path, "utf8");
}

/** Atomically write a `0600` file, refusing symlinks and non-regular targets. */
export function writeSecureFile(
  path: string,
  content: string | Uint8Array,
): void {
  if (!isAbsolute(path)) throw new StateStoreError("invalid_state");
  const dir = ensureSecureDirectory(dirname(path));
  assertNoSymlinkSegments(path);
  const existing = lstatOrNull(path);
  if (existing) {
    if (existing.isSymbolicLink()) throw new StateStoreError("symlink_denied");
    if (!existing.isFile()) throw new StateStoreError("not_secure_file");
  }
  const temp = join(dir, `.mars-tmp-${randomBytes(8).toString("hex")}`);
  try {
    const fd = openSync(temp, "wx", SECURE_FILE_MODE);
    try {
      const data =
        typeof content === "string"
          ? Buffer.from(content, "utf8")
          : Buffer.from(content);
      writeSync(fd, data);
      try {
        fsyncSync(fd);
      } catch {
        // Some filesystems do not support fsync on this handle.
      }
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(temp, SECURE_FILE_MODE);
    } catch {
      // Best effort.
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    if (error instanceof StateStoreError) throw error;
    throw new StateStoreError("write_failed");
  }
}

/** Remove a regular file, refusing symlinks. Missing files are ignored. */
export function removeSecureFile(path: string): boolean {
  if (!isAbsolute(path)) throw new StateStoreError("invalid_state");
  assertNoSymlinkSegments(path);
  const stats = lstatOrNull(path);
  if (!stats) return false;
  if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
  if (!stats.isFile()) throw new StateStoreError("not_secure_file");
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

export function writeSecureJson(path: string, value: unknown): void {
  writeSecureFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function readSecureJson(path: string): unknown {
  const raw = readSecureFile(path);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new StateStoreError("invalid_state");
  }
}

export function readSecureJsonIfExists(path: string): unknown {
  const raw = readSecureFileIfExists(path);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new StateStoreError("invalid_state");
  }
}

// ---------------------------------------------------------------------------
// Audit JSONL (bounded, append-only, secret-free)
// ---------------------------------------------------------------------------

export interface HostAuditRecord {
  at: string;
  base_id: string | null;
  action: string;
  request_hash: string | null;
  decision: "allowed" | "denied";
  detail: string;
}

export interface WorkerAuditRecord {
  at: string;
  base_id: string | null;
  action: string;
  request_hash: string | null;
  decision: "allowed" | "denied";
  detail: string;
}

export function safeAuditDetail(
  detail: string,
  secrets: readonly string[] = [],
): string {
  const at = new Date(0).toISOString();
  try {
    const entry: BaseAuditEntry = {
      at,
      action: "detail",
      detail: typeof detail === "string" ? detail : "",
      outcome: "allowed",
    };
    const [safe] = sanitizeAudit([entry], secrets);
    const text = safe?.detail ?? "[redacted]";
    return text.replace(/[\r\n\t]/g, " ").slice(0, 200);
  } catch {
    return "[redacted]";
  }
}

/**
 * Append one JSONL audit record. The file stays bounded to `maxBytes` by
 * dropping the oldest complete lines when needed (newest records always stay).
 * Lines are complete JSON strings; no secret values are added here.
 */
export function appendAuditJsonl(
  path: string,
  record: HostAuditRecord | WorkerAuditRecord,
  maxBytes = MAX_AUDIT_FILE_BYTES,
): void {
  assertNoSymlinkSegments(path);
  const existing = readSecureFileIfExists(path);
  const stats = lstatOrNull(path);
  if (stats) {
    if (stats.isSymbolicLink()) throw new StateStoreError("symlink_denied");
    if (!stats.isFile()) throw new StateStoreError("not_secure_file");
  }
  const line = `${JSON.stringify(record)}\n`;
  const data = Buffer.from((existing ?? "") + line, "utf8");
  if (data.length <= maxBytes) {
    // True append keeps the log append-only when it stays under the bound.
    if (existing === null) {
      writeSecureFile(path, line);
    } else {
      const fd = openSync(path, "a", SECURE_FILE_MODE);
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
      try {
        chmodSync(path, SECURE_FILE_MODE);
      } catch {
        // Best effort.
      }
    }
    return;
  }
  const lines = (existing ?? "").split("\n").filter(Boolean);
  lines.push(line.trimEnd());
  while (
    lines.length > 1 &&
    Buffer.byteLength(`${lines.join("\n")}\n`, "utf8") > maxBytes
  ) {
    lines.shift();
  }
  writeSecureFile(path, `${lines.join("\n")}\n`);
}

export function readAuditJsonl<T extends HostAuditRecord | WorkerAuditRecord>(
  path: string,
): T[] {
  const raw = readSecureFileIfExists(path);
  if (raw === null) return [];
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as T;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.at === "string"
      ) {
        out.push(parsed);
      }
    } catch {
      // Skip a torn line rather than failing the whole log.
    }
  }
  return out;
}

/** Append one BaseAuditEntry to a JSONL file, scrubbing known secrets. */
export function appendBaseAudit(
  path: string,
  baseId: string | null,
  entry: BaseAuditEntry,
  requestHash: string | null = null,
  secrets: readonly string[] = [],
): void {
  const [safe] = sanitizeAudit([entry], secrets);
  const detail = (safe?.detail ?? "[redacted]")
    .replace(/[\r\n\t]/g, " ")
    .slice(0, 200);
  appendAuditJsonl(path, {
    at: entry.at,
    base_id: baseId,
    action: entry.action.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 48),
    request_hash: requestHash,
    decision: entry.outcome,
    detail,
  });
}

/** Validate that a BaseAuditEntry detail contains no secret shapes. */
export function assertSafeAudit(
  entry: BaseAuditEntry,
  secrets: readonly string[] = [],
): void {
  const log: BaseAuditEntry[] = [];
  try {
    addAudit(log, entry, secrets);
  } catch (error) {
    if (error instanceof BasePairingError) throw error;
    throw new BasePairingError("audit_secret");
  }
}

// ---------------------------------------------------------------------------
// Path helpers shared by host and worker stores
// ---------------------------------------------------------------------------

export function secureJoin(root: string, ...parts: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw new StateStoreError("invalid_state");
  }
  return target;
}
