/**
 * Bases framing and codec (B1): canonical CBOR, bounded control and file chunk
 * frames, AEAD sealing with session/sequence binding, replay protection and the
 * protocol caps from BASES_PROTOCOL.md §4.2, §4.4 and §6.
 *
 * Wire layout: every frame is `4-byte big-endian length || canonical CBOR map`.
 * The largest control frame is 1 MiB. Anything larger or malformed is a
 * protocol error and closes the channel.
 *
 * Sealed (session) frames use AES-256-GCM under the pairing session key with a
 * fresh 128-bit nonce per frame. The associated data binds the session id, the
 * sequence number and the frame type (for chunks, the chunk header fields).
 * The session key comes from `deriveSessionKey` in pairing.ts; no second key
 * schedule lives here.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { Duplex } from "node:stream";

export const BASE_PROTO = "mars-base/1";
export const MAX_CONTROL_FRAME_BYTES = 1024 * 1024;
export const MAX_CHUNK_BYTES = 256 * 1024;
export const MAX_CHUNK_FRAME_BYTES = MAX_CHUNK_BYTES + 64 * 1024;
export const MAX_IN_FLIGHT_REQUESTS = 32;
export const MAX_FILE_TRANSFER_BYTES = 1024 * 1024 * 1024;
export const MAX_SESSION_TRANSFER_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_CBOR_DEPTH = 16;
export const MAX_CBOR_MAP_ITEMS = 8192;
export const MAX_CBOR_ARRAY_ITEMS = 65536;
export const MAX_CBOR_TEXT_BYTES = 1024 * 1024;
export const MAX_CBOR_BYTES_BYTES = 1024 * 1024;
export const FRAME_NONCE_BYTES = 16;
const GCM_TAG_BYTES = 16;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

// ---------------------------------------------------------------------------
// Errors (fixed strings; never echo secret values, bodies or raw input)
// ---------------------------------------------------------------------------

export type CborErrorCode =
  | "unsupported_type"
  | "unsupported_simple"
  | "indefinite_length"
  | "non_canonical"
  | "duplicate_key"
  | "map_key_order"
  | "invalid_utf8"
  | "depth_exceeded"
  | "limit_exceeded"
  | "truncated"
  | "trailing_bytes"
  | "invalid_integer";

export class CborError extends Error {
  constructor(readonly code: CborErrorCode) {
    super(CBOR_ERROR_MESSAGES[code]);
    this.name = "CborError";
  }
}

export const CBOR_ERROR_MESSAGES: Record<CborErrorCode, string> = {
  unsupported_type: "This CBOR type is not supported.",
  unsupported_simple: "This CBOR simple value is not supported.",
  indefinite_length: "Indefinite-length CBOR is not allowed.",
  non_canonical: "The CBOR encoding is not canonical.",
  duplicate_key: "The CBOR map has a duplicate key.",
  map_key_order: "The CBOR map keys are not in canonical order.",
  invalid_utf8: "The CBOR text is not valid UTF-8.",
  depth_exceeded: "The CBOR nesting is too deep.",
  limit_exceeded: "The CBOR value is above the limit.",
  truncated: "The CBOR input is truncated.",
  trailing_bytes: "The CBOR input has trailing bytes.",
  invalid_integer: "The CBOR integer is not valid.",
};

export type FrameErrorCode =
  | "frame_too_large"
  | "truncated_frame"
  | "empty_frame"
  | "bad_cbor"
  | "bad_proto"
  | "unknown_type"
  | "invalid_frame"
  | "bad_ciphertext"
  | "chunk_too_large"
  | "chunk_hash_mismatch"
  | "hash_mismatch"
  | "size_mismatch"
  | "offset_mismatch"
  | "cap_exceeded"
  | "too_many_requests"
  | "no_session"
  | "frame_too_large_value";

export const FRAME_ERROR_MESSAGES: Record<FrameErrorCode, string> = {
  frame_too_large: "The frame is above the 1 MiB limit.",
  frame_too_large_value: "A value in the frame is above the limit.",
  truncated_frame: "The frame is truncated.",
  empty_frame: "The frame is empty.",
  bad_cbor: "The frame is not valid canonical CBOR.",
  bad_proto: "The protocol version does not match mars-base/1.",
  unknown_type: "The frame type is not known.",
  invalid_frame: "The frame fields are not valid.",
  bad_ciphertext: "The sealed frame did not authenticate.",
  chunk_too_large: "The file chunk is above the 256 KiB limit.",
  chunk_hash_mismatch: "The file chunk hash does not match.",
  hash_mismatch: "The file hash does not match.",
  size_mismatch: "The file size does not match.",
  offset_mismatch: "The file chunk offset is not valid.",
  cap_exceeded: "The transfer limit was reached.",
  too_many_requests: "There are more than 32 requests in flight.",
  no_session: "The channel has no session key yet.",
};

export class BaseFrameError extends Error {
  constructor(readonly code: FrameErrorCode) {
    super(FRAME_ERROR_MESSAGES[code]);
    this.name = "BaseFrameError";
  }
}

// ---------------------------------------------------------------------------
// Strict canonical CBOR (subset: uint, nint, bytes, text, array, map, bool, null)
// ---------------------------------------------------------------------------

function encodeHead(major: number, value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CborError("invalid_integer");
  }
  const base = major << 5;
  if (value < 24) return Buffer.from([base | value]);
  if (value < 0x100) return Buffer.from([base | 24, value]);
  if (value < 0x10000) {
    return Buffer.from([base | 25, value >>> 8, value & 0xff]);
  }
  if (value < 0x100000000) {
    const out = Buffer.alloc(5);
    out[0] = base | 26;
    out.writeUInt32BE(value, 1);
    return out;
  }
  const out = Buffer.alloc(9);
  out[0] = base | 27;
  out.writeUInt32BE(Math.floor(value / 0x100000000), 1);
  out.writeUInt32BE(value >>> 0, 5);
  return out;
}

function encodeValue(value: unknown, depth: number): Buffer {
  if (depth > MAX_CBOR_DEPTH) throw new CborError("depth_exceeded");
  if (value === null) return Buffer.from([0xf6]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new CborError("unsupported_type");
    if (value >= 0) return encodeHead(0, value);
    const n = -1 - value;
    if (!Number.isSafeInteger(n)) throw new CborError("invalid_integer");
    return encodeHead(1, n);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    if (bytes.length > MAX_CBOR_TEXT_BYTES)
      throw new CborError("limit_exceeded");
    // Reject lone surrogates: they are not valid UTF-8 text.
    if (
      value.includes("\ufffd") &&
      !bytes.includes(Buffer.from("\ufffd", "utf8"))
    ) {
      throw new CborError("invalid_utf8");
    }
    return Buffer.concat([encodeHead(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) {
    if (value.length > MAX_CBOR_BYTES_BYTES) {
      throw new CborError("limit_exceeded");
    }
    const bytes = Buffer.from(value);
    return Buffer.concat([encodeHead(2, bytes.length), bytes]);
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CBOR_ARRAY_ITEMS)
      throw new CborError("limit_exceeded");
    return Buffer.concat([
      encodeHead(4, value.length),
      ...value.map((item) => encodeValue(item, depth + 1)),
    ]);
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.entries(record).filter(([, v]) => v !== undefined);
    if (entries.length > MAX_CBOR_MAP_ITEMS)
      throw new CborError("limit_exceeded");
    const pairs = entries.map(([key, item]) => {
      if (typeof key !== "string") throw new CborError("unsupported_type");
      const keyBytes = encodeValue(key, depth + 1);
      const valueBytes = encodeValue(item, depth + 1);
      return { keyBytes, valueBytes };
    });
    pairs.sort((a, b) => Buffer.compare(a.keyBytes, b.keyBytes));
    for (let i = 1; i < pairs.length; i++) {
      if (Buffer.compare(pairs[i - 1]!.keyBytes, pairs[i]!.keyBytes) === 0) {
        throw new CborError("duplicate_key");
      }
    }
    return Buffer.concat([
      encodeHead(5, pairs.length),
      ...pairs.flatMap((pair) => [pair.keyBytes, pair.valueBytes]),
    ]);
  }
  throw new CborError("unsupported_type");
}

/** Encode a value as canonical CBOR from the supported subset. */
export function encodeCanonicalCbor(value: unknown): Buffer {
  return encodeValue(value, 0);
}

interface Reader {
  buf: Buffer;
  pos: number;
}

function readByte(reader: Reader): number {
  if (reader.pos >= reader.buf.length) throw new CborError("truncated");
  const byte = reader.buf[reader.pos]!;
  reader.pos += 1;
  return byte;
}

function readArgument(reader: Reader, info: number): number {
  if (info < 24) return info;
  if (info === 24) {
    const value = readByte(reader);
    if (value < 24) throw new CborError("non_canonical");
    return value;
  }
  if (info === 25) {
    if (reader.pos + 2 > reader.buf.length) throw new CborError("truncated");
    const value = reader.buf.readUInt16BE(reader.pos);
    reader.pos += 2;
    if (value < 0x100) throw new CborError("non_canonical");
    return value;
  }
  if (info === 26) {
    if (reader.pos + 4 > reader.buf.length) throw new CborError("truncated");
    const value = reader.buf.readUInt32BE(reader.pos);
    reader.pos += 4;
    if (value < 0x10000) throw new CborError("non_canonical");
    return value;
  }
  if (info === 27) {
    if (reader.pos + 8 > reader.buf.length) throw new CborError("truncated");
    const high = reader.buf.readUInt32BE(reader.pos);
    const low = reader.buf.readUInt32BE(reader.pos + 4);
    reader.pos += 8;
    if (high > 0x1fffff) throw new CborError("invalid_integer");
    const value = high * 0x100000000 + low;
    if (!Number.isSafeInteger(value)) throw new CborError("invalid_integer");
    if (value < 0x100000000) throw new CborError("non_canonical");
    return value;
  }
  if (info === 31) throw new CborError("indefinite_length");
  throw new CborError("non_canonical");
}

function readValue(reader: Reader, depth: number): unknown {
  if (depth > MAX_CBOR_DEPTH) throw new CborError("depth_exceeded");
  const initial = readByte(reader);
  const major = initial >> 5;
  const info = initial & 31;
  if (major === 0) return readArgument(reader, info);
  if (major === 1) {
    const n = readArgument(reader, info);
    const value = -1 - n;
    if (!Number.isSafeInteger(value)) throw new CborError("invalid_integer");
    return value;
  }
  if (major === 2) {
    const length = readArgument(reader, info);
    if (length > MAX_CBOR_BYTES_BYTES) throw new CborError("limit_exceeded");
    if (reader.pos + length > reader.buf.length)
      throw new CborError("truncated");
    const out = Buffer.from(
      reader.buf.subarray(reader.pos, reader.pos + length),
    );
    reader.pos += length;
    return out;
  }
  if (major === 3) {
    const length = readArgument(reader, info);
    if (length > MAX_CBOR_TEXT_BYTES) throw new CborError("limit_exceeded");
    if (reader.pos + length > reader.buf.length)
      throw new CborError("truncated");
    const raw = reader.buf.subarray(reader.pos, reader.pos + length);
    reader.pos += length;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new CborError("invalid_utf8");
    }
  }
  if (major === 4) {
    const length = readArgument(reader, info);
    if (length > MAX_CBOR_ARRAY_ITEMS) throw new CborError("limit_exceeded");
    if (length > reader.buf.length - reader.pos)
      throw new CborError("truncated");
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) out.push(readValue(reader, depth + 1));
    return out;
  }
  if (major === 5) {
    const length = readArgument(reader, info);
    if (length > MAX_CBOR_MAP_ITEMS) throw new CborError("limit_exceeded");
    if (length * 2 > reader.buf.length - reader.pos)
      throw new CborError("truncated");
    const out: Record<string, unknown> = {};
    let previousKey: Buffer | null = null;
    for (let i = 0; i < length; i++) {
      const keyStart = reader.pos;
      const key = readValue(reader, depth + 1);
      if (typeof key !== "string") throw new CborError("unsupported_type");
      const keyBytes = reader.buf.subarray(keyStart, reader.pos);
      if (previousKey) {
        const cmp = Buffer.compare(previousKey, keyBytes);
        if (cmp === 0) throw new CborError("duplicate_key");
        if (cmp > 0) throw new CborError("map_key_order");
      }
      previousKey = keyBytes;
      const value = readValue(reader, depth + 1);
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (major === 6) throw new CborError("unsupported_type");
  // Major type 7: only false, true, null. Reject floats, undefined, break and
  // every other simple value.
  if (info === 20) return false;
  if (info === 21) return true;
  if (info === 22) return null;
  if (info >= 25 && info <= 27) throw new CborError("unsupported_type");
  throw new CborError("unsupported_simple");
}

/** Decode exactly one canonical CBOR value. Trailing bytes are rejected. */
export function decodeCanonicalCbor(input: Uint8Array): unknown {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const reader: Reader = { buf, pos: 0 };
  const value = readValue(reader, 0);
  if (reader.pos !== buf.length) throw new CborError("trailing_bytes");
  return value;
}

// ---------------------------------------------------------------------------
// Control frames: known types and field validation
// ---------------------------------------------------------------------------

export const CONTROL_FRAME_TYPES = [
  "hello",
  "pair_request",
  "pair_accept",
  "safety_confirm",
  "folder_request",
  "grant_folder",
  "revoke_grant",
  "set_policy",
  "policy_ack",
  "fs_list",
  "fs_read",
  "fs_write",
  "fs_result",
  "fs_diff",
  "fs_tree",
  "fs_snapshot",
  "fs_restore",
  "exec_request",
  "exec_pending",
  "exec_denied",
  "exec_approval",
  "exec_output",
  "job_cancel",
  "heartbeat",
  "revoke",
  "stop_all",
  "error",
] as const;

export type ControlFrameType = (typeof CONTROL_FRAME_TYPES)[number];
const CONTROL_TYPE_SET: ReadonlySet<string> = new Set(CONTROL_FRAME_TYPES);

export interface ControlFrame {
  proto: string;
  type: ControlFrameType;
  seq: number;
  req_id?: string;
  [key: string]: unknown;
}

export function isControlFrameType(value: unknown): value is ControlFrameType {
  return typeof value === "string" && CONTROL_TYPE_SET.has(value);
}

const REQ_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GRANT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const BASE_ID_RE = /^[A-Za-z0-9_-]{3,48}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]{8,4096}$/;

function invalidFrame(field?: string): never {
  void field;
  throw new BaseFrameError("invalid_frame");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

function isUint(value: unknown, max = MAX_SAFE_INT): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= max
  );
}

function reqString(
  obj: Record<string, unknown>,
  field: string,
  max = 4096,
): string {
  const value = obj[field];
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    invalidFrame(field);
  if (value.includes("\0")) invalidFrame(field);
  return value;
}

function optString(
  obj: Record<string, unknown>,
  field: string,
  max = 4096,
): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || value.includes("\0"))
    invalidFrame(field);
  return value;
}

function reqUint(
  obj: Record<string, unknown>,
  field: string,
  max = MAX_SAFE_INT,
): number {
  const value = obj[field];
  if (!isUint(value, max)) invalidFrame(field);
  return value;
}

function optUint(
  obj: Record<string, unknown>,
  field: string,
  max = MAX_SAFE_INT,
): number | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (!isUint(value, max)) invalidFrame(field);
  return value;
}

function reqBool(obj: Record<string, unknown>, field: string): boolean {
  const value = obj[field];
  if (typeof value !== "boolean") invalidFrame(field);
  return value;
}

function reqOneOf<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const value = obj[field];
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  )
    invalidFrame(field);
  return value as T;
}

function reqReqId(obj: Record<string, unknown>): string {
  const value = obj.req_id;
  if (typeof value !== "string" || !REQ_ID_RE.test(value))
    invalidFrame("req_id");
  return value;
}

function reqStringArray(
  obj: Record<string, unknown>,
  field: string,
  maxItems: number,
): void {
  const value = obj[field];
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems)
    invalidFrame(field);
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      item.length > 4096 ||
      item.includes("\0")
    )
      invalidFrame(field);
  }
}

function validateFrameFields(
  type: ControlFrameType,
  obj: Record<string, unknown>,
): void {
  switch (type) {
    case "hello": {
      reqOneOf(obj, "role", ["host", "worker"] as const);
      optUint(obj, "proto_version", 1000);
      optString(obj, "worker_version", 128);
      optString(obj, "os", 64);
      optString(obj, "arch", 64);
      optString(obj, "agreement_public_key", 4096);
      optString(obj, "nonce", 256);
      optString(obj, "session_id", 128);
      if (obj.caps !== undefined) {
        if (!Array.isArray(obj.caps) || obj.caps.length > 64)
          invalidFrame("caps");
        for (const cap of obj.caps) {
          if (typeof cap !== "string" || cap.length === 0 || cap.length > 64)
            invalidFrame("caps");
        }
      }
      break;
    }
    case "pair_request": {
      const key = reqString(obj, "join_key", 128);
      if (!key.startsWith("mars-join-")) invalidFrame("join_key");
      reqString(obj, "worker_public_key", 4096);
      reqString(obj, "worker_agreement_public_key", 4096);
      reqString(obj, "device_name", 80);
      const nonce = reqString(obj, "nonce", 256);
      if (!BASE64URL_RE.test(nonce)) invalidFrame("nonce");
      optString(obj, "os", 64);
      optString(obj, "arch", 64);
      optString(obj, "worker_version", 128);
      break;
    }
    case "pair_accept": {
      const baseId = reqString(obj, "base_id", 48);
      if (!BASE_ID_RE.test(baseId)) invalidFrame("base_id");
      const sessionId = reqString(obj, "session_id", 128);
      if (!SESSION_ID_RE.test(sessionId)) invalidFrame("session_id");
      reqString(obj, "base_name", 48);
      reqString(obj, "host_public_key", 4096);
      reqString(obj, "host_agreement_public_key", 4096);
      reqString(obj, "safety_phrase", 64);
      reqString(obj, "signature", 256);
      reqString(obj, "client_cert", 16384);
      reqString(obj, "client_key", 8192);
      const expires = reqUint(obj, "client_cert_expires_at");
      if (expires <= 0) invalidFrame("client_cert_expires_at");
      break;
    }
    case "safety_confirm": {
      reqString(obj, "session_id", 128);
      reqBool(obj, "ok");
      break;
    }
    case "folder_request": {
      reqReqId(obj);
      const path = reqString(obj, "candidate_path", 4096);
      if (!path.startsWith("/")) invalidFrame("candidate_path");
      if (obj.mode !== undefined) reqOneOf(obj, "mode", ["ro", "rw"] as const);
      break;
    }
    case "grant_folder": {
      reqReqId(obj);
      const allowed = reqBool(obj, "allowed");
      if (allowed) {
        const path = reqString(obj, "path", 4096);
        if (!path.startsWith("/")) invalidFrame("path");
        reqOneOf(obj, "mode", ["ro", "rw"] as const);
        const grantId = reqString(obj, "grant_id", 64);
        if (!GRANT_ID_RE.test(grantId)) invalidFrame("grant_id");
      } else {
        optString(obj, "path", 4096);
        optString(obj, "mode", 8);
        optString(obj, "grant_id", 64);
      }
      break;
    }
    case "revoke_grant": {
      const grantId = reqString(obj, "grant_id", 64);
      if (!GRANT_ID_RE.test(grantId)) invalidFrame("grant_id");
      break;
    }
    case "set_policy": {
      reqString(obj, "base_id", 48);
      reqOneOf(obj, "policy", ["read_only", "read_write", "full"] as const);
      break;
    }
    case "policy_ack": {
      reqString(obj, "base_id", 48);
      reqOneOf(obj, "policy", ["read_only", "read_write", "full"] as const);
      reqBool(obj, "ok");
      optString(obj, "error", 128);
      break;
    }
    case "fs_list": {
      reqReqId(obj);
      reqString(obj, "grant_id", 64);
      reqString(obj, "rel_path", 4096);
      optUint(obj, "depth", 32);
      break;
    }
    case "fs_read": {
      reqReqId(obj);
      reqString(obj, "grant_id", 64);
      reqString(obj, "rel_path", 4096);
      reqUint(obj, "offset", MAX_FILE_TRANSFER_BYTES);
      reqUint(obj, "len", MAX_FILE_TRANSFER_BYTES);
      break;
    }
    case "fs_write": {
      reqReqId(obj);
      reqString(obj, "grant_id", 64);
      reqString(obj, "rel_path", 4096);
      reqOneOf(obj, "mode", ["create", "replace", "patch"] as const);
      const size = reqUint(obj, "size", MAX_FILE_TRANSFER_BYTES);
      if (obj.expected_sha256 !== undefined && obj.expected_sha256 !== null) {
        if (
          typeof obj.expected_sha256 !== "string" ||
          !SHA256_RE.test(obj.expected_sha256)
        ) {
          invalidFrame("expected_sha256");
        }
      }
      if (obj.mode === "replace" && typeof obj.expected_sha256 !== "string") {
        invalidFrame("expected_sha256");
      }
      if (size > MAX_FILE_TRANSFER_BYTES) invalidFrame("size");
      break;
    }
    case "fs_result": {
      reqReqId(obj);
      reqBool(obj, "ok");
      const sha = obj.sha256;
      if (sha !== undefined && sha !== null) {
        if (typeof sha !== "string" || !SHA256_RE.test(sha))
          invalidFrame("sha256");
      }
      optUint(obj, "size", MAX_FILE_TRANSFER_BYTES);
      if (obj.tree_hash !== undefined) {
        if (typeof obj.tree_hash !== "string" || !SHA256_RE.test(obj.tree_hash))
          invalidFrame("tree_hash");
      }
      optString(obj, "error", 128);
      optString(obj, "snapshot_id", 64);
      if (obj.entries !== undefined) {
        if (!Array.isArray(obj.entries) || obj.entries.length > 1000)
          invalidFrame("entries");
        for (const entry of obj.entries) {
          if (!isRecord(entry)) invalidFrame("entries");
          reqString(entry, "name", 512);
          reqOneOf(entry, "kind", ["file", "dir"] as const);
          if (
            entry.size !== null &&
            entry.size !== undefined &&
            !isUint(entry.size, MAX_FILE_TRANSFER_BYTES)
          ) {
            invalidFrame("entries");
          }
        }
      }
      if (obj.files !== undefined) {
        if (!Array.isArray(obj.files) || obj.files.length > 10000)
          invalidFrame("files");
        for (const entry of obj.files) {
          if (!isRecord(entry)) invalidFrame("files");
          reqString(entry, "path", 4096);
          reqOneOf(entry, "status", ["added", "modified", "deleted"] as const);
          for (const field of ["beforeSha256", "afterSha256"] as const) {
            const v = entry[field];
            if (v !== null && (typeof v !== "string" || !SHA256_RE.test(v)))
              invalidFrame("files");
          }
        }
      }
      optUint(obj, "file_count", 100000000);
      optUint(obj, "restored", 100000000);
      optUint(obj, "deleted", 100000000);
      if (obj.changed !== undefined && typeof obj.changed !== "boolean")
        invalidFrame("changed");
      break;
    }
    case "fs_diff":
    case "fs_tree":
    case "fs_snapshot": {
      reqReqId(obj);
      break;
    }
    case "fs_restore": {
      reqReqId(obj);
      reqString(obj, "snapshot_id", 64);
      break;
    }
    case "exec_request": {
      reqReqId(obj);
      reqString(obj, "grant_id", 64);
      reqStringArray(obj, "argv", 128);
      reqString(obj, "cwd", 4096);
      if (obj.env_diff !== undefined) {
        if (!isRecord(obj.env_diff)) invalidFrame("env_diff");
        const entries = Object.entries(obj.env_diff);
        if (entries.length > 64) invalidFrame("env_diff");
        for (const [name, value] of entries) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
            invalidFrame("env_diff");
          if (
            typeof value !== "string" ||
            value.length > 4096 ||
            value.includes("\0")
          )
            invalidFrame("env_diff");
        }
      }
      optUint(obj, "timeout_secs", 3600);
      optUint(obj, "output_cap", MAX_CONTROL_FRAME_BYTES);
      if (obj.purpose !== undefined) {
        if (typeof obj.purpose !== "string" || obj.purpose.length > 200)
          invalidFrame("purpose");
      }
      if (obj.stdin_sha256 !== undefined) {
        if (
          typeof obj.stdin_sha256 !== "string" ||
          !SHA256_RE.test(obj.stdin_sha256)
        )
          invalidFrame("stdin_sha256");
      }
      break;
    }
    case "exec_pending": {
      reqReqId(obj);
      const hash = reqString(obj, "request_hash", 64);
      if (!SHA256_RE.test(hash)) invalidFrame("request_hash");
      break;
    }
    case "exec_approval": {
      reqReqId(obj);
      const hash = reqString(obj, "request_hash", 64);
      if (!SHA256_RE.test(hash)) invalidFrame("request_hash");
      const token = reqString(obj, "approval_token", 128);
      if (!BASE64URL_RE.test(token)) invalidFrame("approval_token");
      const approvedAt = reqUint(obj, "approved_at");
      if (approvedAt <= 0) invalidFrame("approved_at");
      reqBool(obj, "ask_local");
      break;
    }
    case "exec_denied": {
      reqReqId(obj);
      reqString(obj, "reason", 64);
      optString(obj, "detail", 200);
      break;
    }
    case "exec_output": {
      reqReqId(obj);
      reqOneOf(obj, "stream", ["stdout", "stderr"] as const);
      reqUint(obj, "seq", MAX_SAFE_INT);
      if (typeof obj.data !== "string" || obj.data.length > MAX_CHUNK_BYTES)
        invalidFrame("data");
      reqBool(obj, "done");
      if (obj.exit_code !== undefined && !Number.isSafeInteger(obj.exit_code))
        invalidFrame("exit_code");
      if (obj.cancelled !== undefined && typeof obj.cancelled !== "boolean")
        invalidFrame("cancelled");
      if (obj.truncated !== undefined && typeof obj.truncated !== "boolean")
        invalidFrame("truncated");
      break;
    }
    case "job_cancel": {
      reqReqId(obj);
      optUint(obj, "grace_secs", 300);
      break;
    }
    case "heartbeat": {
      reqUint(obj, "ts");
      if (obj.role !== undefined)
        reqOneOf(obj, "role", ["host", "worker"] as const);
      break;
    }
    case "revoke": {
      reqString(obj, "base_id", 48);
      reqString(obj, "reason", 128);
      break;
    }
    case "error": {
      if (
        obj.req_id !== undefined &&
        (typeof obj.req_id !== "string" || !REQ_ID_RE.test(obj.req_id))
      ) {
        invalidFrame("req_id");
      }
      reqString(obj, "code", 64);
      reqString(obj, "message", 300);
      break;
    }
    case "stop_all": {
      if (obj.reason !== undefined && typeof obj.reason !== "string")
        invalidFrame("reason");
      if (typeof obj.reason === "string" && obj.reason.length > 128)
        invalidFrame("reason");
      break;
    }
    default:
      invalidFrame();
  }
}

/** Validate a decoded control frame. Unknown extra fields are ignored. */
export function validateControlFrame(input: unknown): ControlFrame {
  if (!isRecord(input)) throw new BaseFrameError("invalid_frame");
  if (input.proto !== BASE_PROTO) throw new BaseFrameError("bad_proto");
  if (!isControlFrameType(input.type)) throw new BaseFrameError("unknown_type");
  if (!isUint(input.seq)) throw new BaseFrameError("invalid_frame");
  const type = input.type;
  validateFrameFields(type, input);
  const frame: ControlFrame = {
    proto: BASE_PROTO,
    type,
    seq: input.seq,
  };
  if (typeof input.req_id === "string") frame.req_id = input.req_id;
  for (const [key, value] of Object.entries(input)) {
    if (key === "proto" || key === "type" || key === "seq" || key === "req_id")
      continue;
    frame[key] = value;
  }
  return frame;
}

/** Build a frame map with proto, type and seq; body fields follow the type. */
export function buildControlFrame(
  input: { type: ControlFrameType; seq: number } & Record<string, unknown>,
): ControlFrame {
  const frame: Record<string, unknown> = { ...input, proto: BASE_PROTO };
  return validateControlFrame(frame);
}

/** Plain (unsealed) control frame bytes: 4-byte length + canonical CBOR. */
export function encodePlainControlFrame(frame: ControlFrame): Buffer {
  const valid = validateControlFrame(frame);
  const body = encodeCanonicalCbor(valid);
  if (body.length > MAX_CONTROL_FRAME_BYTES)
    throw new BaseFrameError("frame_too_large");
  const out = Buffer.alloc(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** Decode one plain control frame (length prefix + canonical CBOR). */
export function decodePlainControlFrame(bytes: Uint8Array): ControlFrame {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 4) throw new BaseFrameError("truncated_frame");
  const length = buf.readUInt32BE(0);
  if (length === 0) throw new BaseFrameError("empty_frame");
  if (length > MAX_CONTROL_FRAME_BYTES)
    throw new BaseFrameError("frame_too_large");
  if (buf.length !== 4 + length) throw new BaseFrameError("truncated_frame");
  let decoded: unknown;
  try {
    decoded = decodeCanonicalCbor(buf.subarray(4));
  } catch {
    throw new BaseFrameError("bad_cbor");
  }
  return validateControlFrame(decoded);
}

// ---------------------------------------------------------------------------
// Sealed frames (AES-256-GCM under the pairing session key)
// ---------------------------------------------------------------------------

function sessionKeyBytes(sessionKey: string): Buffer {
  const key = Buffer.from(sessionKey, "base64url");
  if (key.length !== 32) throw new BaseFrameError("bad_ciphertext");
  return key;
}

function sealBytes(
  key: Buffer,
  nonce: Buffer,
  plaintext: Buffer,
  aad: Buffer,
): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([body, tag]);
}

function openBytes(
  key: Buffer,
  nonce: Buffer,
  sealed: Buffer,
  aad: Buffer,
): Buffer {
  if (sealed.length < GCM_TAG_BYTES) throw new BaseFrameError("bad_ciphertext");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_BYTES));
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new BaseFrameError("bad_ciphertext");
  }
}

function controlAad(sessionId: string, seq: number, type: string): Buffer {
  return encodeCanonicalCbor(["control", sessionId, seq, type]);
}

function chunkAad(header: {
  sessionId: string;
  seq: number;
  reqId: string;
  offset: number;
  sha256: string;
  final: boolean;
}): Buffer {
  return encodeCanonicalCbor([
    "chunk",
    header.sessionId,
    header.seq,
    header.reqId,
    header.offset,
    header.sha256,
    header.final,
  ]);
}

export interface SealedControlOptions {
  sessionKey: string;
  sessionId: string;
  seq: number;
  frame: ControlFrame;
}

/** Seal one control frame into a wire envelope map (length prefix added by caller). */
export function sealControlEnvelope(
  options: SealedControlOptions,
): Record<string, unknown> {
  const frame = validateControlFrame(options.frame);
  if (frame.seq !== options.seq) throw new BaseFrameError("invalid_frame");
  const key = sessionKeyBytes(options.sessionKey);
  const nonce = randomBytes(FRAME_NONCE_BYTES);
  const plaintext = encodeCanonicalCbor(frame);
  const ciphertext = sealBytes(
    key,
    nonce,
    plaintext,
    controlAad(options.sessionId, options.seq, frame.type),
  );
  return {
    k: "c",
    v: 1,
    sid: options.sessionId,
    seq: options.seq,
    type: frame.type,
    n: nonce,
    c: ciphertext,
  };
}

export interface SealChunkOptions {
  sessionKey: string;
  sessionId: string;
  seq: number;
  reqId: string;
  offset: number;
  data: Uint8Array;
  final: boolean;
}

/** Seal one file chunk into a wire envelope map. */
export function sealChunkEnvelope(
  options: SealChunkOptions,
): Record<string, unknown> {
  if (options.data.length > MAX_CHUNK_BYTES)
    throw new BaseFrameError("chunk_too_large");
  if (!REQ_ID_RE.test(options.reqId)) throw new BaseFrameError("invalid_frame");
  if (!isUint(options.offset, MAX_FILE_TRANSFER_BYTES))
    throw new BaseFrameError("invalid_frame");
  if (!isUint(options.seq)) throw new BaseFrameError("invalid_frame");
  const data = Buffer.from(options.data);
  const sha256 = sha256Hex(data);
  const key = sessionKeyBytes(options.sessionKey);
  const nonce = randomBytes(FRAME_NONCE_BYTES);
  const ciphertext = sealBytes(
    key,
    nonce,
    data,
    chunkAad({
      sessionId: options.sessionId,
      seq: options.seq,
      reqId: options.reqId,
      offset: options.offset,
      sha256,
      final: options.final,
    }),
  );
  return {
    k: "f",
    v: 1,
    sid: options.sessionId,
    seq: options.seq,
    req_id: options.reqId,
    offset: options.offset,
    sha256,
    final: options.final,
    n: nonce,
    c: ciphertext,
  };
}

export interface ReceivedChunk {
  req_id: string;
  seq: number;
  offset: number;
  sha256: string;
  final: boolean;
  data: Buffer;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// Channel: length-prefixed frames over a duplex stream with replay protection
// ---------------------------------------------------------------------------

export type FrameDropReason = "old_session" | "replay";

export interface FrameChannelOptions {
  stream: Duplex;
  role: "host" | "worker";
  maxControlBytes?: number;
  maxChunkBytes?: number;
  onControl?: (frame: ControlFrame) => void;
  onChunk?: (chunk: ReceivedChunk) => void;
  onDrop?: (reason: FrameDropReason) => void;
  onError?: (error: BaseFrameError) => void;
  onClose?: () => void;
}

interface ChannelSession {
  sessionId: string;
  sessionKey: string;
}

/**
 * One framed, optionally sealed control stream over TLS (or a relay tunnel).
 * Incoming frames must carry a strictly increasing `seq`; repeated or lower
 * values and frames for an older session id are dropped and reported, never
 * decoded. Oversized, truncated or malformed frames close the channel.
 */
export class FrameChannel {
  readonly role: "host" | "worker";
  private readonly stream: Duplex;
  private readonly maxControlBytes: number;
  private readonly maxChunkBytes: number;
  private readonly onControl?: (frame: ControlFrame) => void;
  private readonly onChunk?: (chunk: ReceivedChunk) => void;
  private readonly onDrop?: (reason: FrameDropReason) => void;
  private readonly onError?: (error: BaseFrameError) => void;
  private readonly onClose?: () => void;
  private session: ChannelSession | null = null;
  private outgoingSeq = 0;
  private incomingSeq = -1;
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private failed: BaseFrameError | null = null;
  private droppedOldSession = 0;
  private droppedReplay = 0;
  private readonly dropLog: FrameDropReason[] = [];

  constructor(options: FrameChannelOptions) {
    this.stream = options.stream;
    this.role = options.role;
    this.maxControlBytes = options.maxControlBytes ?? MAX_CONTROL_FRAME_BYTES;
    this.maxChunkBytes = options.maxChunkBytes ?? MAX_CHUNK_BYTES;
    if (options.onControl) this.onControl = options.onControl;
    if (options.onChunk) this.onChunk = options.onChunk;
    if (options.onDrop) this.onDrop = options.onDrop;
    if (options.onError) this.onError = options.onError;
    if (options.onClose) this.onClose = options.onClose;
    this.stream.on("data", (chunk: Buffer | string) => {
      this.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    this.stream.on("error", () => {
      this.fail(new BaseFrameError("truncated_frame"));
    });
    this.stream.on("close", () => {
      if (!this.closed) {
        if (this.buffer.length > 0 && !this.failed)
          this.protocolError("truncated_frame");
        else this.finish();
      }
    });
    this.stream.on("end", () => {
      if (!this.closed) {
        if (this.buffer.length > 0 && !this.failed)
          this.protocolError("truncated_frame");
        else this.finish();
      }
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get currentSessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  get drops(): {
    oldSession: number;
    replay: number;
    log: readonly FrameDropReason[];
  } {
    return {
      oldSession: this.droppedOldSession,
      replay: this.droppedReplay,
      log: this.dropLog.slice(),
    };
  }

  /** Switch the channel to a session key and session id; counters reset to 0. */
  enableSession(sessionId: string, sessionKey: string): void {
    if (!SESSION_ID_RE.test(sessionId))
      throw new BaseFrameError("invalid_frame");
    sessionKeyBytes(sessionKey);
    this.session = { sessionId, sessionKey };
    this.outgoingSeq = 0;
    this.incomingSeq = -1;
  }

  /** Drop the session key (used on revoke/close); a fresh channel needs a new session. */
  clearSession(): void {
    this.session = null;
  }

  sendControl(
    input: { type: ControlFrameType } & Record<string, unknown>,
  ): number {
    if (this.closed) throw new BaseFrameError("truncated_frame");
    const seq = this.outgoingSeq;
    const frame = buildControlFrame({ ...input, seq });
    this.outgoingSeq += 1;
    let wire: Buffer;
    if (this.session) {
      const envelope = sealControlEnvelope({
        sessionKey: this.session.sessionKey,
        sessionId: this.session.sessionId,
        seq,
        frame,
      });
      wire = this.lengthPrefixed(envelope, this.maxControlBytes);
    } else {
      wire = encodePlainControlFrame(frame);
    }
    this.write(wire);
    return seq;
  }

  sendChunk(input: {
    reqId: string;
    offset: number;
    data: Uint8Array;
    final: boolean;
  }): number {
    if (this.closed) throw new BaseFrameError("truncated_frame");
    if (!this.session) throw new BaseFrameError("no_session");
    if (input.data.length > this.maxChunkBytes)
      throw new BaseFrameError("chunk_too_large");
    const seq = this.outgoingSeq;
    const envelope = sealChunkEnvelope({
      sessionKey: this.session.sessionKey,
      sessionId: this.session.sessionId,
      seq,
      reqId: input.reqId,
      offset: input.offset,
      data: input.data,
      final: input.final,
    });
    this.outgoingSeq += 1;
    this.write(this.lengthPrefixed(envelope, MAX_CHUNK_FRAME_BYTES));
    return seq;
  }

  private lengthPrefixed(
    envelope: Record<string, unknown>,
    maxBytes: number,
  ): Buffer {
    const body = encodeCanonicalCbor(envelope);
    if (body.length > maxBytes) throw new BaseFrameError("frame_too_large");
    const out = Buffer.alloc(4 + body.length);
    out.writeUInt32BE(body.length, 0);
    body.copy(out, 4);
    return out;
  }

  private write(wire: Buffer): void {
    if (this.closed) throw new BaseFrameError("truncated_frame");
    try {
      this.stream.write(wire);
    } catch {
      this.fail(new BaseFrameError("truncated_frame"));
      throw new BaseFrameError("truncated_frame");
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 4) return;
      const length = this.buffer.readUInt32BE(0);
      if (length === 0) {
        this.protocolError("empty_frame");
        return;
      }
      if (length > this.maxControlBytes) {
        this.protocolError("frame_too_large");
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      try {
        this.handleFrame(body);
      } catch (error) {
        if (error instanceof BaseFrameError) {
          this.protocolError(error.code);
          return;
        }
        this.protocolError("bad_cbor");
        return;
      }
      if (this.closed) return;
    }
  }

  private handleFrame(body: Buffer): void {
    let decoded: unknown;
    try {
      decoded = decodeCanonicalCbor(body);
    } catch {
      throw new BaseFrameError("bad_cbor");
    }
    if (!isRecord(decoded)) throw new BaseFrameError("bad_cbor");
    if (this.session) {
      this.handleSealed(decoded, this.session);
    } else {
      const frame = validateControlFrame(decoded);
      if (frame.seq <= this.incomingSeq) {
        this.drop("replay");
        return;
      }
      this.incomingSeq = frame.seq;
      this.onControl?.(frame);
    }
  }

  private handleSealed(
    decoded: Record<string, unknown>,
    session: ChannelSession,
  ): void {
    const kind = decoded.k;
    if (kind !== "c" && kind !== "f") throw new BaseFrameError("bad_cbor");
    if (decoded.v !== 1) throw new BaseFrameError("bad_cbor");
    if (typeof decoded.sid !== "string" || !SESSION_ID_RE.test(decoded.sid)) {
      throw new BaseFrameError("bad_cbor");
    }
    const seq = decoded.seq;
    if (!isUint(seq)) throw new BaseFrameError("bad_cbor");
    const nonce = decoded.n;
    const ciphertext = decoded.c;
    if (!(nonce instanceof Uint8Array) || nonce.length !== FRAME_NONCE_BYTES) {
      throw new BaseFrameError("bad_ciphertext");
    }
    if (!(ciphertext instanceof Uint8Array))
      throw new BaseFrameError("bad_ciphertext");
    // Old-session frames are dropped before any key use or sequence update.
    if (decoded.sid !== session.sessionId) {
      this.drop("old_session");
      return;
    }
    if (seq <= this.incomingSeq) {
      this.drop("replay");
      return;
    }
    const key = sessionKeyBytes(session.sessionKey);
    if (kind === "c") {
      const type = decoded.type;
      if (typeof type !== "string" || !isControlFrameType(type)) {
        throw new BaseFrameError("unknown_type");
      }
      if (ciphertext.length > this.maxControlBytes) {
        throw new BaseFrameError("frame_too_large");
      }
      const plaintext = openBytes(
        key,
        Buffer.from(nonce),
        Buffer.from(ciphertext),
        controlAad(session.sessionId, seq, type),
      );
      let parsed: unknown;
      try {
        parsed = decodeCanonicalCbor(plaintext);
      } catch {
        throw new BaseFrameError("bad_cbor");
      }
      const frame = validateControlFrame(parsed);
      if (frame.seq !== seq || frame.type !== type) {
        throw new BaseFrameError("invalid_frame");
      }
      this.incomingSeq = seq;
      this.onControl?.(frame);
      return;
    }
    // Chunk frame.
    const reqId = decoded.req_id;
    const offset = decoded.offset;
    const sha256 = decoded.sha256;
    const final = decoded.final;
    if (typeof reqId !== "string" || !REQ_ID_RE.test(reqId)) {
      throw new BaseFrameError("invalid_frame");
    }
    if (!isUint(offset, MAX_FILE_TRANSFER_BYTES))
      throw new BaseFrameError("invalid_frame");
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
      throw new BaseFrameError("invalid_frame");
    }
    if (typeof final !== "boolean") throw new BaseFrameError("invalid_frame");
    if (ciphertext.length - GCM_TAG_BYTES > this.maxChunkBytes) {
      throw new BaseFrameError("chunk_too_large");
    }
    const data = openBytes(
      key,
      Buffer.from(nonce),
      Buffer.from(ciphertext),
      chunkAad({
        sessionId: session.sessionId,
        seq,
        reqId,
        offset,
        sha256,
        final,
      }),
    );
    if (data.length > this.maxChunkBytes)
      throw new BaseFrameError("chunk_too_large");
    if (sha256Hex(data) !== sha256)
      throw new BaseFrameError("chunk_hash_mismatch");
    this.incomingSeq = seq;
    this.onChunk?.({ req_id: reqId, seq, offset, sha256, final, data });
  }

  private drop(reason: FrameDropReason): void {
    if (reason === "old_session") this.droppedOldSession += 1;
    else this.droppedReplay += 1;
    if (this.dropLog.length < 128) this.dropLog.push(reason);
    this.onDrop?.(reason);
  }

  private protocolError(code: FrameErrorCode): void {
    this.fail(new BaseFrameError(code));
  }

  private fail(error: BaseFrameError): void {
    if (this.failed) return;
    this.failed = error;
    this.onError?.(error);
    this.finish();
    try {
      this.stream.destroy();
    } catch {
      // The stream is already gone.
    }
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    try {
      this.onClose?.();
    } catch {
      // Close callbacks must not throw into the stream.
    }
  }

  close(): void {
    if (this.closed) return;
    this.finish();
    try {
      this.stream.end();
    } catch {
      // The stream already ended.
    }
  }

  destroy(): void {
    this.closed = true;
    try {
      this.stream.destroy();
    } catch {
      // The stream already ended.
    }
  }
}

// ---------------------------------------------------------------------------
// Chunk assembly: running hash, final size and per-file cap before any write
// ---------------------------------------------------------------------------

export interface ChunkReceiverOptions {
  reqId: string;
  expectedSize?: number;
  maxBytes?: number;
}

export interface AssembledFile {
  data: Buffer;
  sha256: string;
  size: number;
}

/**
 * Collect bounded chunks for one request. Every chunk must be contiguous from
 * offset 0, carry its own SHA-256, stay under the 256 KiB chunk cap and the
 * file cap, and end with `final: true`. Nothing is returned until the running
 * hash and final size match.
 */
export class ChunkReceiver {
  private readonly chunks: Buffer[] = [];
  private received = 0;
  private running = createHash("sha256");
  private expectedSha: string | null = null;
  private finished = false;
  private readonly reqId: string;
  private readonly expectedSize?: number;
  private readonly maxBytes: number;

  constructor(options: ChunkReceiverOptions) {
    this.reqId = options.reqId;
    this.maxBytes = options.maxBytes ?? MAX_FILE_TRANSFER_BYTES;
    if (options.expectedSize !== undefined) {
      this.expectedSize = options.expectedSize;
      if (options.expectedSize > this.maxBytes)
        throw new BaseFrameError("cap_exceeded");
    }
  }

  get bytesReceived(): number {
    return this.received;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  push(chunk: ReceivedChunk): void {
    if (this.finished) throw new BaseFrameError("invalid_frame");
    if (chunk.req_id !== this.reqId) throw new BaseFrameError("invalid_frame");
    if (chunk.data.length > MAX_CHUNK_BYTES)
      throw new BaseFrameError("chunk_too_large");
    if (chunk.offset !== this.received)
      throw new BaseFrameError("offset_mismatch");
    if (sha256Hex(chunk.data) !== chunk.sha256) {
      throw new BaseFrameError("chunk_hash_mismatch");
    }
    if (this.received + chunk.data.length > this.maxBytes) {
      throw new BaseFrameError("cap_exceeded");
    }
    if (
      this.expectedSize !== undefined &&
      this.received + chunk.data.length > this.expectedSize
    ) {
      throw new BaseFrameError("size_mismatch");
    }
    if (chunk.final) {
      const finalHash = this.running.copy();
      finalHash.update(chunk.data);
      this.expectedSha = finalHash.digest("hex");
    }
    this.running.update(chunk.data);
    this.received += chunk.data.length;
    this.chunks.push(Buffer.from(chunk.data));
    if (chunk.final) {
      this.finished = true;
      if (
        this.expectedSize !== undefined &&
        this.received !== this.expectedSize
      ) {
        throw new BaseFrameError("size_mismatch");
      }
    }
  }

  /** Return the verified bytes. Throws when no final chunk arrived or the hash is wrong. */
  finish(expectedSha256?: string): AssembledFile {
    if (!this.finished) throw new BaseFrameError("truncated_frame");
    const data = Buffer.concat(this.chunks);
    const digest = sha256Hex(data);
    if (this.expectedSha !== null && digest !== this.expectedSha) {
      throw new BaseFrameError("hash_mismatch");
    }
    if (expectedSha256 !== undefined && digest !== expectedSha256) {
      throw new BaseFrameError("hash_mismatch");
    }
    if (data.length !== this.received)
      throw new BaseFrameError("size_mismatch");
    return { data, sha256: digest, size: data.length };
  }
}

/** Split `data` into chunks of at most MAX_CHUNK_BYTES. */
export function splitFileChunks(
  data: Uint8Array,
  size = MAX_CHUNK_BYTES,
): Uint8Array[] {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_CHUNK_BYTES) {
    throw new BaseFrameError("chunk_too_large");
  }
  const out: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += size) {
    out.push(data.subarray(offset, Math.min(data.length, offset + size)));
  }
  if (out.length === 0) out.push(new Uint8Array(0));
  return out;
}

// ---------------------------------------------------------------------------
// Transfer caps and in-flight request limit
// ---------------------------------------------------------------------------

/** Byte caps: 1 GiB per file and 4 GiB per session. */
export class TransferBudget {
  private sessionBytes = 0;
  private readonly fileBytes = new Map<string, number>();

  constructor(
    private readonly maxFileBytes: number = MAX_FILE_TRANSFER_BYTES,
    private readonly maxSessionBytes: number = MAX_SESSION_TRANSFER_BYTES,
  ) {}

  add(reqId: string, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new BaseFrameError("invalid_frame");
    }
    const nextFile = (this.fileBytes.get(reqId) ?? 0) + bytes;
    if (nextFile > this.maxFileBytes) throw new BaseFrameError("cap_exceeded");
    if (this.sessionBytes + bytes > this.maxSessionBytes) {
      throw new BaseFrameError("cap_exceeded");
    }
    this.fileBytes.set(reqId, nextFile);
    this.sessionBytes += bytes;
  }

  sessionTotal(): number {
    return this.sessionBytes;
  }

  fileTotal(reqId: string): number {
    return this.fileBytes.get(reqId) ?? 0;
  }
}

/** At most 32 in-flight requests per Base. */
export class InFlightTracker {
  private readonly active = new Set<string>();

  constructor(private readonly limit: number = MAX_IN_FLIGHT_REQUESTS) {}

  get count(): number {
    return this.active.size;
  }

  acquire(reqId: string): void {
    if (this.active.has(reqId)) return;
    if (this.active.size >= this.limit) {
      throw new BaseFrameError("too_many_requests");
    }
    this.active.add(reqId);
  }

  release(reqId: string): void {
    this.active.delete(reqId);
  }

  clear(): void {
    this.active.clear();
  }
}
