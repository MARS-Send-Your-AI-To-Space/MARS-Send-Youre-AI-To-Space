import { describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { connect, createServer, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import {
  BaseFrameError,
  buildControlFrame,
  CborError,
  ChunkReceiver,
  CONTROL_FRAME_TYPES,
  decodeCanonicalCbor,
  decodePlainControlFrame,
  encodeCanonicalCbor,
  encodePlainControlFrame,
  FrameChannel,
  type FrameDropReason,
  InFlightTracker,
  MAX_CBOR_DEPTH,
  MAX_CHUNK_BYTES,
  MAX_CONTROL_FRAME_BYTES,
  MAX_FILE_TRANSFER_BYTES,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_SESSION_TRANSFER_BYTES,
  type ReceivedChunk,
  sha256Hex,
  splitFileChunks,
  TransferBudget,
  validateControlFrame,
} from "./framing";

const HEX = (value: unknown) => encodeCanonicalCbor(value).toString("hex");

function expectCborError(fn: () => unknown, code: CborError["code"]) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CborError);
  expect((caught as CborError).code).toBe(code);
}

function expectFrameError(fn: () => unknown, code: BaseFrameError["code"]) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BaseFrameError);
  expect((caught as BaseFrameError).code).toBe(code);
}

describe("canonical CBOR codec", () => {
  test("round trips the supported types and uses minimal canonical encodings", () => {
    expect(HEX(0)).toBe("00");
    expect(HEX(23)).toBe("17");
    expect(HEX(24)).toBe("1818");
    expect(HEX(255)).toBe("18ff");
    expect(HEX(256)).toBe("190100");
    expect(HEX(65536)).toBe("1a00010000");
    expect(HEX(-1)).toBe("20");
    expect(HEX(-24)).toBe("37");
    expect(HEX(-25)).toBe("3818");
    expect(HEX(true)).toBe("f5");
    expect(HEX(false)).toBe("f4");
    expect(HEX(null)).toBe("f6");
    expect(HEX("a")).toBe("6161");
    expect(HEX("")).toBe("60");
    expect(HEX([1, 2, 3])).toBe("83010203");
    expect(HEX({ b: 2, a: 1 })).toBe("a2616101616202");
    expect(HEX({ bb: 1, a: 2 })).toBe("a261610262626201");
    expect(HEX(new Uint8Array([1, 2]))).toBe("420102");

    const value = {
      proto: "mars-base/1",
      type: "fs_result",
      seq: 7,
      ok: true,
      size: 42,
      sha256: null,
      entries: [{ name: "a.txt", kind: "file", size: 3 }],
      data: new Uint8Array([0, 255]),
    };
    const decoded = decodeCanonicalCbor(encodeCanonicalCbor(value));
    expect(decoded).toEqual(value);
    expect(encodeCanonicalCbor(decoded)).toEqual(encodeCanonicalCbor(value));
  });

  test("rejects floats, tags, indefinite lengths, simple values and non-minimal integers", () => {
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("f93c00", "hex")),
      "unsupported_type",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("fb3ff0000000000000", "hex")),
      "unsupported_type",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("c001", "hex")),
      "unsupported_type",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("9f01ff", "hex")),
      "indefinite_length",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("bf616101ff", "hex")),
      "indefinite_length",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("e0", "hex")),
      "unsupported_simple",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("f7", "hex")),
      "unsupported_simple",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("1805", "hex")),
      "non_canonical",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("190005", "hex")),
      "non_canonical",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("1b0000000000000005", "hex")),
      "non_canonical",
    );
    expectCborError(() => encodeCanonicalCbor(1.5), "unsupported_type");
    expectCborError(() => encodeCanonicalCbor(undefined), "unsupported_type");
  });

  test("rejects duplicate keys, wrong key order, non-text keys, trailing bytes and bad UTF-8", () => {
    // {a:1, a:2}
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("a2616101616102", "hex")),
      "duplicate_key",
    );
    // {b:1, a:2}
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("a2616201616102", "hex")),
      "map_key_order",
    );
    // {1: 2}
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("a10102", "hex")),
      "unsupported_type",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("0000", "hex")),
      "trailing_bytes",
    );
    // text of length 2 with invalid UTF-8
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("62fffe", "hex")),
      "invalid_utf8",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("4201", "hex")),
      "truncated",
    );
    expectCborError(
      () => decodeCanonicalCbor(Buffer.from("81", "hex")),
      "truncated",
    );
  });

  test("enforces the maximum nesting depth", () => {
    let value: unknown = 0;
    for (let i = 0; i < MAX_CBOR_DEPTH; i++) value = [value];
    const encoded = encodeCanonicalCbor(value);
    expect(decodeCanonicalCbor(encoded)).toEqual(value);
    let tooDeep: unknown = 0;
    for (let i = 0; i < MAX_CBOR_DEPTH + 2; i++) tooDeep = [tooDeep];
    expectCborError(() => encodeCanonicalCbor(tooDeep), "depth_exceeded");
    const raw = Buffer.concat([
      Buffer.alloc(MAX_CBOR_DEPTH + 2, 0x81),
      Buffer.from([0x00]),
    ]);
    expectCborError(() => decodeCanonicalCbor(raw), "depth_exceeded");
  });
});

describe("control frames", () => {
  const base = {
    proto: "mars-base/1",
    type: "heartbeat",
    seq: 0,
    ts: 1_760_000_000_000,
  };

  test("plain frames round trip and ignore unknown extra fields", () => {
    const frame = buildControlFrame({ type: "heartbeat", seq: 0, ts: 123 });
    const encoded = encodePlainControlFrame(frame);
    expect(encoded.readUInt32BE(0)).toBe(encoded.length - 4);
    expect(decodePlainControlFrame(encoded)).toEqual(frame);

    const withExtra = validateControlFrame({ ...base, extra_field: "ignored" });
    expect(withExtra.type).toBe("heartbeat");
    expect(withExtra.extra_field).toBe("ignored");
  });

  test("rejects unknown types, bad proto, bad enums, missing fields and malformed frames", () => {
    expectFrameError(
      () => validateControlFrame({ ...base, type: "nope" }),
      "unknown_type",
    );
    expectFrameError(
      () => validateControlFrame({ ...base, proto: "mars-base/2" }),
      "bad_proto",
    );
    expectFrameError(
      () => validateControlFrame({ ...base, seq: -1 }),
      "invalid_frame",
    );
    expectFrameError(
      () => validateControlFrame({ ...base, seq: 1.5 }),
      "invalid_frame",
    );
    expectFrameError(
      () =>
        validateControlFrame({
          type: "set_policy",
          proto: "mars-base/1",
          seq: 1,
          base_id: "base-1234",
          policy: "root",
        }),
      "invalid_frame",
    );
    expectFrameError(
      () =>
        validateControlFrame({
          type: "heartbeat",
          proto: "mars-base/1",
          seq: 1,
        }),
      "invalid_frame",
    );
    expectFrameError(
      () =>
        validateControlFrame({
          type: "fs_read",
          proto: "mars-base/1",
          seq: 1,
          req_id: "r1",
          grant_id: "g1",
          rel_path: "a",
          offset: 0,
        }),
      "invalid_frame",
    );
    expectFrameError(
      () =>
        validateControlFrame({
          type: "exec_request",
          proto: "mars-base/1",
          seq: 1,
          req_id: "r1",
          grant_id: "g1",
          argv: ["echo", 1],
          cwd: "/tmp",
        }),
      "invalid_frame",
    );
    expectFrameError(
      () =>
        validateControlFrame({
          type: "exec_output",
          proto: "mars-base/1",
          seq: 1,
          req_id: "r1",
          stream: "console",
          data: "",
          done: true,
        }),
      "invalid_frame",
    );
    expect(CONTROL_FRAME_TYPES.length).toBeGreaterThan(20);

    const oversized = Buffer.alloc(4);
    oversized.writeUInt32BE(MAX_CONTROL_FRAME_BYTES + 1, 0);
    expectFrameError(
      () => decodePlainControlFrame(oversized),
      "frame_too_large",
    );
    const empty = Buffer.from([0, 0, 0, 0]);
    expectFrameError(() => decodePlainControlFrame(empty), "empty_frame");
    expectFrameError(
      () => decodePlainControlFrame(Buffer.from([0, 0, 0, 1, 0xff])),
      "bad_cbor",
    );
  });
});

const SESSION_ID = "session-0123456789abcdef";
const SESSION_KEY = Buffer.alloc(32, 7).toString("base64url");

async function socketPair(): Promise<[Socket, Socket]> {
  return new Promise((resolve) => {
    let client: Socket | undefined;
    const server = createServer((serverSock) => {
      server.close();
      if (client) resolve([serverSock, client]);
    });
    server.listen(0, "127.0.0.1", () => {
      client = connect({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
      });
    });
  });
}

async function tick(ms = 15): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

interface ChannelPairOptions {
  onHostDrop?: (reason: FrameDropReason) => void;
  onWorkerDrop?: (reason: FrameDropReason) => void;
}

async function channelPair(options: ChannelPairOptions = {}) {
  const [hostSock, workerSock] = await socketPair();
  const hostFrames: unknown[] = [];
  const workerFrames: unknown[] = [];
  const hostChunks: ReceivedChunk[] = [];
  const workerChunks: ReceivedChunk[] = [];
  const drops: FrameDropReason[] = [];
  const errors: BaseFrameError[] = [];
  const host = new FrameChannel({
    stream: hostSock,
    role: "host",
    onControl: (frame) => hostFrames.push(frame),
    onChunk: (chunk) => hostChunks.push(chunk),
    onError: (error) => errors.push(error),
    onDrop: (reason) => {
      drops.push(reason);
      options.onHostDrop?.(reason);
    },
  });
  const worker = new FrameChannel({
    stream: workerSock,
    role: "worker",
    onControl: (frame) => workerFrames.push(frame),
    onChunk: (chunk) => workerChunks.push(chunk),
    onError: (error) => errors.push(error),
    onDrop: (reason) => {
      drops.push(reason);
      options.onWorkerDrop?.(reason);
    },
  });
  return {
    host,
    worker,
    hostSock,
    workerSock,
    hostFrames,
    workerFrames,
    hostChunks,
    workerChunks,
    drops,
    errors,
  };
}

describe("sealed FrameChannel", () => {
  test("encrypts control frames, binds session/seq/type and round trips chunks", async () => {
    const pair = await channelPair();
    pair.host.enableSession(SESSION_ID, SESSION_KEY);
    pair.worker.enableSession(SESSION_ID, SESSION_KEY);

    pair.host.sendControl({ type: "heartbeat", ts: 100 });
    pair.host.sendControl({
      type: "fs_result",
      req_id: "req-1",
      ok: true,
      sha256: null,
      size: 5,
    });
    const chunk = new TextEncoder().encode("hello");
    pair.host.sendChunk({
      reqId: "req-1",
      offset: 0,
      data: chunk,
      final: true,
    });
    await tick();

    expect(pair.workerFrames).toEqual([
      { proto: "mars-base/1", type: "heartbeat", seq: 0, ts: 100 },
      {
        proto: "mars-base/1",
        type: "fs_result",
        seq: 1,
        req_id: "req-1",
        ok: true,
        sha256: null,
        size: 5,
      },
    ]);
    expect(pair.workerChunks).toHaveLength(1);
    expect(pair.workerChunks[0]!.req_id).toBe("req-1");
    expect(pair.workerChunks[0]!.data.toString("utf8")).toBe("hello");
    expect(pair.workerChunks[0]!.sha256).toBe(sha256Hex(chunk));
    expect(pair.workerChunks[0]!.final).toBe(true);
    expect(pair.errors).toEqual([]);
    pair.host.destroy();
    pair.worker.destroy();

    // The wire bytes never contain the plaintext frame or chunk data.
    const probe = new PassThrough();
    const raw: Buffer[] = [];
    probe.on("data", (d: Buffer) => raw.push(Buffer.from(d)));
    const sender = new FrameChannel({ stream: probe, role: "host" });
    sender.enableSession(SESSION_ID, SESSION_KEY);
    sender.sendControl({ type: "heartbeat", ts: 424242 });
    sender.sendChunk({
      reqId: "req-secret",
      offset: 0,
      data: Buffer.from("plaintext-body"),
      final: true,
    });
    await tick();
    const text = Buffer.concat(raw).toString("latin1");
    expect(text).not.toContain("plaintext-body");
    expect(text).not.toContain("424242");
    expect(text).not.toContain("ts");
    // The sealed header keeps only routing metadata (type, sid, seq, chunk header).
    expect(text).toContain("session-0123456789abcdef");
  });

  test("drops repeated or lower seq and frames from an old session id, without leaking contents", async () => {
    const pair = await channelPair();
    pair.host.enableSession(SESSION_ID, SESSION_KEY);
    pair.worker.enableSession(SESSION_ID, SESSION_KEY);

    // Capture a valid frame, then replay it.
    const probe = new PassThrough();
    const raw: Buffer[] = [];
    probe.on("data", (d: Buffer) => raw.push(Buffer.from(d)));
    const sender = new FrameChannel({ stream: probe, role: "host" });
    sender.enableSession(SESSION_ID, SESSION_KEY);
    sender.sendControl({ type: "heartbeat", ts: 10 });
    await tick();
    const frameBytes = Buffer.concat(raw);

    // Capture a frame for an old session id.
    const probeOld = new PassThrough();
    const rawOld: Buffer[] = [];
    probeOld.on("data", (d: Buffer) => rawOld.push(Buffer.from(d)));
    const oldSender = new FrameChannel({ stream: probeOld, role: "host" });
    oldSender.enableSession("session-old-000000000000", SESSION_KEY);
    oldSender.sendControl({ type: "heartbeat", ts: 11 });
    await tick();
    const oldFrameBytes = Buffer.concat(rawOld);

    const received: unknown[] = [];
    const dropReasons: FrameDropReason[] = [];
    const errors: BaseFrameError[] = [];
    const receiver = new FrameChannel({
      stream: pair.workerSock,
      role: "worker",
      onDrop: (reason) => dropReasons.push(reason),
      onControl: (frame) => received.push(frame),
      onError: (error) => errors.push(error),
    });
    receiver.enableSession(SESSION_ID, SESSION_KEY);
    // Write raw frames straight to the worker socket.
    pair.hostSock.write(frameBytes);
    pair.hostSock.write(frameBytes);
    pair.hostSock.write(oldFrameBytes);
    await tick();
    expect(received).toHaveLength(1);
    expect((received[0] as { ts: number }).ts).toBe(10);
    expect(dropReasons).toEqual(["replay", "old_session"]);
    expect(receiver.drops).toEqual({
      oldSession: 1,
      replay: 1,
      log: ["replay", "old_session"],
    });
    expect(errors).toEqual([]);
    expect(receiver.isClosed).toBe(false);
    pair.worker.destroy();
    receiver.destroy();
    pair.host.destroy();
  });

  test("closes the channel on tampered ciphertext, oversized length and truncated frames", async () => {
    // Tampered ciphertext.
    const probe = new PassThrough();
    const raw: Buffer[] = [];
    probe.on("data", (d: Buffer) => raw.push(Buffer.from(d)));
    const sender = new FrameChannel({ stream: probe, role: "host" });
    sender.enableSession(SESSION_ID, SESSION_KEY);
    sender.sendControl({ type: "heartbeat", ts: 5 });
    await tick();
    const frame = Buffer.concat(raw);
    // Tamper one byte inside the AEAD ciphertext (not the header).
    const envelope = decodeCanonicalCbor(frame.subarray(4)) as Record<
      string,
      unknown
    >;
    const ciphertext = Buffer.from(envelope.c as Uint8Array);
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
    const tamperedEnvelope = Buffer.concat([
      Buffer.from([0xaa]),
      Buffer.from([0x01]),
    ]);
    void tamperedEnvelope;
    const reencoded = encodeCanonicalCbor({ ...envelope, c: ciphertext });
    const tampered = Buffer.alloc(4 + reencoded.length);
    tampered.writeUInt32BE(reencoded.length, 0);
    reencoded.copy(tampered, 4);
    const errors: BaseFrameError[] = [];
    const input = new PassThrough();
    const receiver = new FrameChannel({
      stream: input,
      role: "worker",
      onError: (error) => errors.push(error),
    });
    receiver.enableSession(SESSION_ID, SESSION_KEY);
    input.write(tampered);
    await tick();
    expect(errors.map((e) => e.code)).toEqual(["bad_ciphertext"]);
    expect(receiver.isClosed).toBe(true);

    // Oversized length prefix.
    const huge = Buffer.alloc(8);
    huge.writeUInt32BE(MAX_CONTROL_FRAME_BYTES + 1, 0);
    const errors2: BaseFrameError[] = [];
    const input2 = new PassThrough();
    const receiver2 = new FrameChannel({
      stream: input2,
      role: "worker",
      onError: (error) => errors2.push(error),
    });
    input2.write(huge);
    await tick();
    expect(errors2.map((e) => e.code)).toEqual(["frame_too_large"]);
    expect(receiver2.isClosed).toBe(true);

    // Truncated frame: header claims 100 bytes, only 10 arrive, then close.
    const truncated = Buffer.alloc(14);
    truncated.writeUInt32BE(100, 0);
    const errors3: BaseFrameError[] = [];
    const input3 = new PassThrough();
    const receiver3 = new FrameChannel({
      stream: input3,
      role: "worker",
      onError: (error) => errors3.push(error),
    });
    input3.write(truncated);
    input3.end();
    await tick();
    expect(errors3.map((e) => e.code)).toEqual(["truncated_frame"]);
    expect(receiver3.isClosed).toBe(true);
  });

  test("chunks are capped at 256 KiB and assembled with running hash and size checks", async () => {
    const pair = await channelPair();
    pair.host.enableSession(SESSION_ID, SESSION_KEY);
    pair.worker.enableSession(SESSION_ID, SESSION_KEY);
    expectFrameError(
      () =>
        pair.host.sendChunk({
          reqId: "req-big",
          offset: 0,
          data: new Uint8Array(MAX_CHUNK_BYTES + 1),
          final: true,
        }),
      "chunk_too_large",
    );

    const payload = new TextEncoder().encode("a".repeat(MAX_CHUNK_BYTES + 100));
    const parts = splitFileChunks(payload);
    expect(parts.map((p) => p.length)).toEqual([MAX_CHUNK_BYTES, 100]);
    const receiver = new ChunkReceiver({
      reqId: "req-file",
      expectedSize: payload.length,
    });
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      const data = parts[i]!;
      pair.host.sendChunk({
        reqId: "req-file",
        offset,
        data,
        final: i === parts.length - 1,
      });
      offset += data.length;
    }
    await tick();
    expect(pair.workerChunks).toHaveLength(2);
    for (const chunk of pair.workerChunks) receiver.push(chunk);
    const assembled = receiver.finish(sha256Hex(payload));
    expect(assembled.size).toBe(payload.length);
    expect(assembled.data.equals(Buffer.from(payload))).toBe(true);
    pair.host.destroy();
    pair.worker.destroy();
  });

  test("chunk hash mismatch, offset gap, size mismatch and missing final fail closed", () => {
    const data = Buffer.from("content");
    const good: ReceivedChunk = {
      req_id: "req-1",
      seq: 0,
      offset: 0,
      sha256: sha256Hex(data),
      final: true,
      data,
    };
    const badHash = new ChunkReceiver({ reqId: "req-1" });
    expectFrameError(
      () => badHash.push({ ...good, sha256: "0".repeat(64) }),
      "chunk_hash_mismatch",
    );
    expect(badHash.bytesReceived).toBe(0);

    const gap = new ChunkReceiver({ reqId: "req-1" });
    gap.push({ ...good, final: false });
    expectFrameError(
      () => gap.push({ ...good, seq: 1, offset: 0, final: false }),
      "offset_mismatch",
    );

    const size = new ChunkReceiver({ reqId: "req-1", expectedSize: 3 });
    expectFrameError(() => size.push(good), "size_mismatch");

    const open = new ChunkReceiver({ reqId: "req-1" });
    open.push({ ...good, final: false });
    expectFrameError(() => open.finish(), "truncated_frame");

    const wrongFinal = new ChunkReceiver({ reqId: "req-1" });
    wrongFinal.push(good);
    expectFrameError(() => wrongFinal.finish("f".repeat(64)), "hash_mismatch");
    expectFrameError(() => wrongFinal.push(good), "invalid_frame");
  });

  test("enforces 32 in-flight requests and the 1 GiB / 4 GiB transfer caps", () => {
    const tracker = new InFlightTracker();
    for (let i = 0; i < MAX_IN_FLIGHT_REQUESTS; i++)
      tracker.acquire(`req-${i}`);
    expect(tracker.count).toBe(MAX_IN_FLIGHT_REQUESTS);
    expectFrameError(
      () => tracker.acquire("req-overflow"),
      "too_many_requests",
    );
    tracker.release("req-0");
    tracker.acquire("req-overflow");
    expect(tracker.count).toBe(MAX_IN_FLIGHT_REQUESTS);
    tracker.clear();
    expect(tracker.count).toBe(0);

    const budget = new TransferBudget();
    expect(MAX_FILE_TRANSFER_BYTES).toBe(1024 * 1024 * 1024);
    expect(MAX_SESSION_TRANSFER_BYTES).toBe(4 * 1024 * 1024 * 1024);
    budget.add("req-a", MAX_FILE_TRANSFER_BYTES);
    expectFrameError(() => budget.add("req-a", 1), "cap_exceeded");
    for (let i = 0; i < 3; i++) budget.add(`req-${i}`, MAX_FILE_TRANSFER_BYTES);
    expect(budget.sessionTotal()).toBe(MAX_SESSION_TRANSFER_BYTES);
    expectFrameError(() => budget.add("req-b", 1), "cap_exceeded");
  });
});
