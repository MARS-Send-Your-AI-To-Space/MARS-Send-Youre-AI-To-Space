/**
 * Self-hosted Bases relay (B3).
 *
 * Both host and worker dial out to the relay over TLS 1.3. A channel opens only
 * with a host-signed ticket bound to the Base id, an opaque random channel id
 * and an expiry. Inside the relay connection the peers run an end-to-end X25519
 * key exchange authenticated with their Ed25519 identities, then carry the
 * sealed control frames and file chunks through an authenticated encrypted
 * tunnel. The relay forwards opaque frames and records only routing ids,
 * coarse time buckets and fixed payload size buckets (1 KiB, 16 KiB, 256 KiB,
 * 1 MiB). It never holds Base keys, join keys, file names, commands or output.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import type { AddressInfo } from "node:net";
import { Duplex } from "node:stream";
import {
  createServer as createTlsServer,
  type TLSSocket,
  type Server as TlsServer,
  connect as tlsConnect,
} from "node:tls";
import {
  type ControlFrame,
  decodeCanonicalCbor,
  encodeCanonicalCbor,
  FrameChannel,
  type ReceivedChunk,
} from "./framing";
import {
  deriveSessionKey,
  generateAgreementKeyPair,
  signWithIdentity,
  verifyWithIdentity,
  x25519SharedSecret,
} from "./pairing";
import { createHello, type HelloFields, verifyHello } from "./session-hello";
import {
  ensureSecureDirectory,
  readSecureJsonIfExists,
  writeSecureJson,
} from "./state-store";
import {
  certificatePinFromPem,
  certificatePublicKey,
  createSelfSignedCertificate,
  TLS_VERSION,
} from "./transport";

export const DEFAULT_RELAY_PORT = 7443;
export const RELAY_BUCKETS = [1024, 16384, 262144, 1048576] as const;
export type RelayBucket = (typeof RELAY_BUCKETS)[number];
export const RELAY_TICKET_TTL_MS = 60_000;
export const RELAY_COARSE_TIME_MS = 5_000;
export const RELAY_MAX_WIRE_BYTES = 1_500_000;
export const RELAY_HELLO_BYTES = 1024;
export const RELAY_PEER_TIMEOUT_MS = 10_000;

export type RelayBucketLabel = "1KiB" | "16KiB" | "256KiB" | "1MiB";

export function relayBucketLabel(bucket: RelayBucket): RelayBucketLabel {
  switch (bucket) {
    case 1024:
      return "1KiB";
    case 16384:
      return "16KiB";
    case 262144:
      return "256KiB";
    case 1048576:
      return "1MiB";
  }
}

function bucketFromBytes(length: number): RelayBucket | null {
  for (const bucket of RELAY_BUCKETS) {
    if (length === bucket) return bucket;
  }
  return null;
}

export type RelayErrorCode =
  | "invalid_config"
  | "listener_failed"
  | "handshake_failed"
  | "bad_message"
  | "host_not_allowed"
  | "invalid_ticket"
  | "ticket_expired"
  | "ticket_used"
  | "base_revoked"
  | "channel_unavailable"
  | "bad_signature"
  | "bad_hello"
  | "peer_closed"
  | "channel_closed"
  | "frame_failed";

const RELAY_ERROR_MESSAGES: Record<RelayErrorCode, string> = {
  invalid_config: "The relay configuration is not valid.",
  listener_failed: "The relay could not listen on the requested address.",
  handshake_failed: "The relay TLS connection failed.",
  bad_message: "The relay message is not valid.",
  host_not_allowed: "The host identity is not allowed on this relay.",
  invalid_ticket: "The relay ticket is not valid.",
  ticket_expired: "The relay ticket has expired.",
  ticket_used: "The relay ticket was already used.",
  base_revoked: "This Base was revoked. Pair it again with a new join line.",
  channel_unavailable: "The relay channel is not available.",
  bad_signature: "The signature does not match the pinned key.",
  bad_hello: "The end-to-end session hello is not valid.",
  peer_closed: "The other peer closed the relay channel.",
  channel_closed: "The relay channel is closed.",
  frame_failed: "The end-to-end relay frame is not valid.",
};

export class RelayError extends Error {
  constructor(readonly code: RelayErrorCode) {
    super(RELAY_ERROR_MESSAGES[code]);
    this.name = "RelayError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

const BASE_ID_RE = /^[A-Za-z0-9_-]{3,48}$/;
const CHANNEL_ID_RE = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Tickets and revocation notices (host-signed)
// ---------------------------------------------------------------------------

export interface RelayTicket {
  v: 1;
  base_id: string;
  channel_id: string;
  /** Unix epoch milliseconds. */
  exp: number;
  host_public_key: string;
  signature: string;
}

export function relayTicketTranscript(ticket: {
  v: 1;
  base_id: string;
  channel_id: string;
  exp: number;
  host_public_key: string;
}): string {
  return JSON.stringify([
    1,
    "mars-relay-ticket-v1",
    ticket.base_id,
    ticket.channel_id,
    ticket.exp,
    ticket.host_public_key,
  ]);
}

export function createRelayTicket(
  identity: { publicKey: string; privateKey: string },
  options: {
    baseId: string;
    ttlMs?: number;
    nowMs?: number;
    channelId?: string;
  },
): RelayTicket {
  if (!BASE_ID_RE.test(options.baseId)) throw new RelayError("invalid_config");
  const now = options.nowMs ?? Date.now();
  const ttl = options.ttlMs ?? RELAY_TICKET_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 10 * 60 * 1000) {
    throw new RelayError("invalid_config");
  }
  const channelId = options.channelId ?? randomBytes(16).toString("hex");
  if (!CHANNEL_ID_RE.test(channelId)) throw new RelayError("invalid_config");
  const unsigned = {
    v: 1 as const,
    base_id: options.baseId,
    channel_id: channelId,
    exp: Math.floor(now + ttl),
    host_public_key: identity.publicKey,
  };
  let signature: string;
  try {
    signature = signWithIdentity(
      identity.privateKey,
      relayTicketTranscript(unsigned),
    );
  } catch {
    throw new RelayError("invalid_config");
  }
  return { ...unsigned, signature };
}

export function verifyRelayTicket(
  ticket: unknown,
  options: { nowMs: number; allowedHostPublicKeys: ReadonlySet<string> },
): { ok: true; ticket: RelayTicket } | { ok: false; error: RelayErrorCode } {
  if (!isRecord(ticket)) return { ok: false, error: "invalid_ticket" };
  const { v, base_id, channel_id, exp, host_public_key, signature } = ticket;
  if (
    v !== 1 ||
    typeof base_id !== "string" ||
    !BASE_ID_RE.test(base_id) ||
    typeof channel_id !== "string" ||
    !CHANNEL_ID_RE.test(channel_id) ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    exp <= 0 ||
    typeof host_public_key !== "string" ||
    typeof signature !== "string"
  ) {
    return { ok: false, error: "invalid_ticket" };
  }
  if (!options.allowedHostPublicKeys.has(host_public_key)) {
    return { ok: false, error: "host_not_allowed" };
  }
  if (options.nowMs >= exp) return { ok: false, error: "ticket_expired" };
  const signatureOk = verifyWithIdentity(
    host_public_key,
    relayTicketTranscript({
      v: 1,
      base_id,
      channel_id,
      exp,
      host_public_key,
    }),
    signature,
  );
  if (!signatureOk) return { ok: false, error: "invalid_ticket" };
  return {
    ok: true,
    ticket: {
      v: 1,
      base_id,
      channel_id,
      exp,
      host_public_key,
      signature,
    },
  };
}

export function relayRevokeTranscript(
  baseId: string,
  hostPublicKey: string,
): string {
  return JSON.stringify([1, "mars-relay-revoke-v1", baseId, hostPublicKey]);
}

/** Host-side ticket issuer: stops issuing tickets for revoked Bases. */
export class RelayTicketIssuer {
  readonly hostPublicKey: string;
  private readonly revoked = new Set<string>();

  constructor(
    private readonly identity: { publicKey: string; privateKey: string },
    private readonly now: () => number = () => Date.now(),
  ) {
    this.hostPublicKey = identity.publicKey;
  }

  issue(options: { baseId: string; ttlMs?: number }): RelayTicket {
    if (this.revoked.has(options.baseId)) throw new RelayError("base_revoked");
    return createRelayTicket(this.identity, {
      baseId: options.baseId,
      nowMs: this.now(),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    });
  }

  revoke(baseId: string): void {
    this.revoked.add(baseId);
  }

  isRevoked(baseId: string): boolean {
    return this.revoked.has(baseId);
  }
}

// ---------------------------------------------------------------------------
// Relay metadata log (routing buckets only; no payload or keys)
// ---------------------------------------------------------------------------

export interface RelayLogEntry {
  at: string;
  event: "open" | "paired" | "data" | "close" | "reject" | "revoke";
  channel_id?: string;
  role?: "host" | "worker";
  size_bucket?: RelayBucketLabel;
}

// ---------------------------------------------------------------------------
// Wire framing over the relay TLS connection
// ---------------------------------------------------------------------------

function encodeWireMessage(message: Record<string, unknown>): Buffer {
  const body = encodeCanonicalCbor(message);
  const out = Buffer.alloc(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

class RelayWire {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly socket: TLSSocket;
  private readonly onMessage: (message: unknown) => void;
  private readonly onClose: () => void;
  private readonly onProtocolError: () => void;

  constructor(
    socket: TLSSocket,
    handlers: {
      onMessage: (message: unknown) => void;
      onClose: () => void;
      onProtocolError: () => void;
    },
  ) {
    this.socket = socket;
    this.onMessage = handlers.onMessage;
    this.onClose = handlers.onClose;
    this.onProtocolError = handlers.onProtocolError;
    socket.on("data", (chunk: Buffer | string) => {
      this.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    socket.on("error", () => {
      this.finish();
    });
    socket.on("close", () => {
      this.finish();
    });
    socket.on("end", () => {
      this.finish();
    });
  }

  send(message: Record<string, unknown>): void {
    if (this.closed) throw new RelayError("channel_closed");
    try {
      this.socket.write(encodeWireMessage(message));
    } catch {
      this.destroy();
      throw new RelayError("channel_closed");
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 4) return;
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > RELAY_MAX_WIRE_BYTES) {
        this.onProtocolError();
        this.destroy();
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let decoded: unknown;
      try {
        decoded = decodeCanonicalCbor(body);
      } catch {
        this.onProtocolError();
        this.destroy();
        return;
      }
      try {
        this.onMessage(decoded);
      } catch (error) {
        if (error instanceof RelayError) {
          this.onProtocolError();
        }
        this.destroy();
        return;
      }
      if (this.closed) return;
    }
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    try {
      this.onClose();
    } catch {
      // Close handlers must not throw into the socket listener.
    }
  }

  destroy(): void {
    if (this.closed) return;
    try {
      this.socket.destroy();
    } catch {
      // Already destroyed.
    }
    this.finish();
  }
}

// ---------------------------------------------------------------------------
// Relay server
// ---------------------------------------------------------------------------

export interface RelayServerOptions {
  host?: string;
  port?: number;
  stateDir?: string;
  certPem?: string;
  keyPem?: string;
  allowedHostPublicKeys: readonly string[];
  onLog?: (entry: RelayLogEntry) => void;
  /** Test/diagnostic hook: receives opaque forwarded payloads, never retains them. */
  onForwardData?: (
    payload: Uint8Array,
    meta: { channel_id: string; role: "host" | "worker" },
  ) => void;
  now?: () => number;
  maxLogEntries?: number;
}

interface RelayPeerState {
  wire: RelayWire;
  role: "host" | "worker" | null;
  channelId: string | null;
  closed: boolean;
}

interface RelayChannel {
  channelId: string;
  baseId: string;
  hostKey: string;
  hostPeer: RelayPeerState | null;
  workerPeer: RelayPeerState | null;
  paired: boolean;
}

export class RelayServer {
  private readonly options: RelayServerOptions;
  private readonly now: () => number;
  private readonly allowedHostPublicKeys: Set<string>;
  private readonly channels = new Map<string, RelayChannel>();
  private readonly consumedChannels = new Set<string>();
  private readonly consumedOrder: string[] = [];
  private readonly revokedBases = new Set<string>();
  private readonly entries: RelayLogEntry[] = [];
  private readonly maxLogEntries: number;
  private server: TlsServer | null = null;
  private readonly peers = new Set<RelayPeerState>();
  private sockets = new Set<TLSSocket>();
  private listeningPort: number | null = null;
  private listeningHost = "127.0.0.1";
  private relayCertPem = "";
  private relayKeyPem = "";
  private readonly hostIdentityFile: string | null = null;

  private constructor(options: RelayServerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.allowedHostPublicKeys = new Set(options.allowedHostPublicKeys);
    this.maxLogEntries = options.maxLogEntries ?? 2_000;
    if (options.stateDir) {
      this.hostIdentityFile = `${options.stateDir}/relay-identity.json`;
    }
    if (this.allowedHostPublicKeys.size === 0)
      throw new RelayError("invalid_config");
  }

  static async start(options: RelayServerOptions): Promise<RelayServer> {
    const relay = new RelayServer(options);
    await relay.startInternal();
    return relay;
  }

  get host(): string {
    return this.listeningHost;
  }

  get port(): number {
    if (this.listeningPort === null) throw new RelayError("listener_failed");
    return this.listeningPort;
  }

  get certPem(): string {
    return this.relayCertPem;
  }

  get pin(): string {
    return certificatePinFromPem(this.relayCertPem);
  }

  logs(): RelayLogEntry[] {
    return this.entries.slice();
  }

  isRevoked(baseId: string): boolean {
    return this.revokedBases.has(baseId);
  }

  private loadCredentials(): void {
    if (this.options.certPem && this.options.keyPem) {
      this.relayCertPem = this.options.certPem;
      this.relayKeyPem = this.options.keyPem;
      return;
    }
    if (this.options.stateDir && this.hostIdentityFile) {
      ensureSecureDirectory(this.options.stateDir);
      const raw = readSecureJsonIfExists(this.hostIdentityFile);
      if (raw !== null) {
        if (
          isRecord(raw) &&
          typeof raw.certPem === "string" &&
          typeof raw.keyPem === "string"
        ) {
          this.relayCertPem = raw.certPem;
          this.relayKeyPem = raw.keyPem;
          return;
        }
        throw new RelayError("invalid_config");
      }
      const created = createSelfSignedCertificate({
        commonName: "mars-base-relay",
        now: this.now(),
      });
      writeSecureJson(this.hostIdentityFile, {
        certPem: created.certPem,
        keyPem: created.keyPem,
      });
      this.relayCertPem = created.certPem;
      this.relayKeyPem = created.keyPem;
      return;
    }
    const created = createSelfSignedCertificate({
      commonName: "mars-base-relay",
      now: this.now(),
    });
    this.relayCertPem = created.certPem;
    this.relayKeyPem = created.keyPem;
  }

  private async startInternal(): Promise<void> {
    this.loadCredentials();
    const bindHost = this.options.host ?? "127.0.0.1";
    const bindPort = this.options.port ?? DEFAULT_RELAY_PORT;
    if (
      bindPort !== 0 &&
      (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535)
    ) {
      throw new RelayError("invalid_config");
    }
    const server = createTlsServer(
      {
        key: this.relayKeyPem,
        cert: this.relayCertPem,
        minVersion: TLS_VERSION,
        maxVersion: TLS_VERSION,
      },
      (socket) => {
        this.acceptSocket(socket);
      },
    );
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", () => reject(new RelayError("listener_failed")));
      server.listen(bindPort, bindHost, () => resolve());
    }).catch((error) => {
      this.server = null;
      throw error instanceof RelayError
        ? error
        : new RelayError("listener_failed");
    });
    const address = server.address() as AddressInfo | string | null;
    if (!address || typeof address === "string") {
      throw new RelayError("listener_failed");
    }
    this.listeningPort = address.port;
    this.listeningHost = bindHost;
  }

  async stop(): Promise<void> {
    for (const peer of [...this.peers]) peer.wire.destroy();
    this.peers.clear();
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    this.sockets.clear();
    this.channels.clear();
    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private log(entry: Omit<RelayLogEntry, "at">): void {
    const coarse =
      Math.floor(this.now() / RELAY_COARSE_TIME_MS) * RELAY_COARSE_TIME_MS;
    const safe: RelayLogEntry = {
      at: new Date(coarse).toISOString(),
      event: entry.event,
    };
    if (
      entry.channel_id !== undefined &&
      CHANNEL_ID_RE.test(entry.channel_id)
    ) {
      safe.channel_id = entry.channel_id;
    }
    if (entry.role !== undefined) safe.role = entry.role;
    if (entry.size_bucket !== undefined) safe.size_bucket = entry.size_bucket;
    // Defense in depth: logs only ever hold the fixed metadata fields above.
    if (this.entries.length < this.maxLogEntries) this.entries.push(safe);
    else {
      this.entries.shift();
      this.entries.push(safe);
    }
    try {
      this.options.onLog?.(safe);
    } catch {
      // Log callbacks must not affect forwarding.
    }
  }

  private rejectPeer(peer: RelayPeerState, code: RelayErrorCode): void {
    try {
      peer.wire.send({ t: "error", code, message: RELAY_ERROR_MESSAGES[code] });
    } catch {
      // Socket already closed.
    }
    this.log({ event: "reject" });
    peer.wire.destroy();
  }

  private acceptSocket(socket: TLSSocket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    const peer: RelayPeerState = {
      wire: null as unknown as RelayWire,
      role: null,
      channelId: null,
      closed: false,
    };
    const wire = new RelayWire(socket, {
      onMessage: (message) => this.handlePeerMessage(peer, message),
      onClose: () => this.handlePeerClose(peer),
      onProtocolError: () => this.log({ event: "reject" }),
    });
    peer.wire = wire;
    this.peers.add(peer);
  }

  private handlePeerMessage(peer: RelayPeerState, message: unknown): void {
    if (!isRecord(message) || typeof message.t !== "string") {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    if (message.t === "revoke") {
      this.handleRevoke(peer, message);
      return;
    }
    if (peer.role === null) {
      if (message.t !== "open") {
        this.rejectPeer(peer, "bad_message");
        return;
      }
      this.handleOpen(peer, message);
      return;
    }
    if (message.t === "data") {
      this.handleData(peer, message);
      return;
    }
    if (message.t === "close") {
      peer.wire.destroy();
      return;
    }
    this.rejectPeer(peer, "bad_message");
  }

  private handleOpen(
    peer: RelayPeerState,
    message: Record<string, unknown>,
  ): void {
    const role = message.role;
    if (role !== "host" && role !== "worker") {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    const verified = verifyRelayTicket(message.ticket, {
      nowMs: this.now(),
      allowedHostPublicKeys: this.allowedHostPublicKeys,
    });
    if (!verified.ok) {
      this.rejectPeer(peer, verified.error);
      return;
    }
    const ticket = verified.ticket;
    if (this.revokedBases.has(ticket.base_id)) {
      this.rejectPeer(peer, "base_revoked");
      return;
    }
    if (this.consumedChannels.has(ticket.channel_id)) {
      this.rejectPeer(peer, "ticket_used");
      return;
    }
    let channel = this.channels.get(ticket.channel_id);
    if (!channel) {
      channel = {
        channelId: ticket.channel_id,
        baseId: ticket.base_id,
        hostKey: ticket.host_public_key,
        hostPeer: null,
        workerPeer: null,
        paired: false,
      };
      this.channels.set(ticket.channel_id, channel);
    } else {
      if (
        channel.baseId !== ticket.base_id ||
        channel.hostKey !== ticket.host_public_key ||
        channel.paired
      ) {
        this.rejectPeer(peer, "channel_unavailable");
        return;
      }
      const existing = role === "host" ? channel.hostPeer : channel.workerPeer;
      if (existing && !existing.closed) {
        this.rejectPeer(peer, "channel_unavailable");
        return;
      }
    }
    peer.role = role;
    peer.channelId = ticket.channel_id;
    if (role === "host") channel.hostPeer = peer;
    else channel.workerPeer = peer;
    this.log({ event: "open", channel_id: ticket.channel_id, role });
    if (channel.hostPeer && channel.workerPeer) {
      channel.paired = true;
      this.log({ event: "paired", channel_id: ticket.channel_id });
      try {
        channel.hostPeer.wire.send({ t: "paired" });
        channel.workerPeer.wire.send({ t: "paired" });
      } catch {
        this.closeChannel(channel, "peer_closed");
      }
    }
  }

  private handleData(
    peer: RelayPeerState,
    message: Record<string, unknown>,
  ): void {
    if (peer.channelId === null || peer.role === null) {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    const channel = this.channels.get(peer.channelId);
    if (!channel || !channel.paired) {
      this.rejectPeer(peer, "channel_unavailable");
      return;
    }
    const payload = message.p;
    if (!(payload instanceof Uint8Array)) {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    const bucket = bucketFromBytes(payload.length);
    if (bucket === null) {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    const other = peer.role === "host" ? channel.workerPeer : channel.hostPeer;
    if (!other || other.closed) {
      this.closeChannel(channel, "peer_closed");
      return;
    }
    this.log({
      event: "data",
      channel_id: peer.channelId,
      role: peer.role,
      size_bucket: relayBucketLabel(bucket),
    });
    try {
      this.options.onForwardData?.(payload, {
        channel_id: peer.channelId,
        role: peer.role,
      });
    } catch {
      // Diagnostic hooks must not affect forwarding.
    }
    try {
      other.wire.send({ t: "data", p: payload });
    } catch {
      this.closeChannel(channel, "peer_closed");
    }
  }

  private handleRevoke(
    peer: RelayPeerState,
    message: Record<string, unknown>,
  ): void {
    const baseId = message.base_id;
    const hostPublicKey = message.host_public_key;
    const signature = message.signature;
    if (
      typeof baseId !== "string" ||
      !BASE_ID_RE.test(baseId) ||
      typeof hostPublicKey !== "string" ||
      typeof signature !== "string"
    ) {
      this.rejectPeer(peer, "bad_message");
      return;
    }
    if (!this.allowedHostPublicKeys.has(hostPublicKey)) {
      this.rejectPeer(peer, "host_not_allowed");
      return;
    }
    const signatureOk = verifyWithIdentity(
      hostPublicKey,
      relayRevokeTranscript(baseId, hostPublicKey),
      signature,
    );
    if (!signatureOk) {
      this.rejectPeer(peer, "bad_signature");
      return;
    }
    this.revokedBases.add(baseId);
    for (const channel of [...this.channels.values()]) {
      if (channel.baseId === baseId) this.closeChannel(channel, "base_revoked");
    }
    this.log({ event: "revoke" });
    try {
      peer.wire.send({ t: "revoked", ok: true });
    } catch {
      // The revoking host socket may already be closed by its channel closing.
    }
  }

  private closeChannel(channel: RelayChannel, _reason: RelayErrorCode): void {
    this.channels.delete(channel.channelId);
    this.consumedChannels.add(channel.channelId);
    this.consumedOrder.push(channel.channelId);
    while (this.consumedOrder.length > 8_192) {
      const oldest = this.consumedOrder.shift();
      if (oldest !== undefined) this.consumedChannels.delete(oldest);
    }
    const peers = [channel.hostPeer, channel.workerPeer];
    for (const peer of peers) {
      if (peer && !peer.closed) {
        peer.closed = true;
        try {
          peer.wire.send({ t: "closed", channel_id: channel.channelId });
        } catch {
          // Socket closing.
        }
        peer.wire.destroy();
      }
    }
    this.log({ event: "close", channel_id: channel.channelId });
  }

  private handlePeerClose(peer: RelayPeerState): void {
    peer.closed = true;
    this.peers.delete(peer);
    if (peer.channelId !== null) {
      const channel = this.channels.get(peer.channelId);
      if (channel) this.closeChannel(channel, "peer_closed");
    }
  }
}

// ---------------------------------------------------------------------------
// Relay data tunnel: padded buckets with AEAD (E2E encryption)
// ---------------------------------------------------------------------------

const TUNNEL_NONCE_BYTES = 12;
const TUNNEL_TAG_BYTES = 16;
const TUNNEL_OVERHEAD = TUNNEL_NONCE_BYTES + TUNNEL_TAG_BYTES + 4;

function chooseBucket(pieceLength: number): RelayBucket {
  for (const bucket of RELAY_BUCKETS) {
    if (pieceLength + TUNNEL_OVERHEAD <= bucket) return bucket;
  }
  throw new RelayError("frame_failed");
}

class RelayTunnel extends Duplex {
  private readonly key: Buffer;
  private readonly aad: Buffer;
  private readonly sendFrame: (payload: Uint8Array) => void;
  private readonly onTunnelError: () => void;
  private closedTunnel = false;

  constructor(options: {
    tunnelKey: string;
    sessionId: string;
    baseId: string;
    sendFrame: (payload: Uint8Array) => void;
    onTunnelError: () => void;
  }) {
    super();
    this.key = Buffer.from(options.tunnelKey, "base64url");
    if (this.key.length !== 32) throw new RelayError("frame_failed");
    this.aad = Buffer.from(
      `mars-relay-e2e-v1|${options.sessionId}|${options.baseId}`,
      "utf8",
    );
    this.sendFrame = options.sendFrame;
    this.onTunnelError = options.onTunnelError;
  }

  private sealPiece(data: Buffer): Buffer {
    const bucket = chooseBucket(data.length);
    const plainLength = bucket - TUNNEL_NONCE_BYTES - TUNNEL_TAG_BYTES;
    const plain = Buffer.alloc(plainLength);
    plain.writeUInt32BE(data.length, 0);
    data.copy(plain, 4);
    const nonce = randomBytes(TUNNEL_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.aad);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, body, tag]);
  }

  override _read(): void {
    // Data is pushed from receive(); nothing to pull.
  }

  override _write(
    chunk: Buffer | string | Uint8Array,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      const data = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? Buffer.from(chunk, encoding)
          : Buffer.from(chunk);
      const maxPiece = 1048576 - TUNNEL_OVERHEAD;
      for (let offset = 0; offset < data.length; offset += maxPiece) {
        const piece = data.subarray(
          offset,
          Math.min(data.length, offset + maxPiece),
        );
        this.sendFrame(this.sealPiece(piece));
      }
      callback();
    } catch {
      callback(new RelayError("channel_closed"));
    }
  }

  receive(payload: Uint8Array): void {
    if (this.closedTunnel) return;
    try {
      const bucket = bucketFromBytes(payload.length);
      if (bucket === null) throw new RelayError("frame_failed");
      const buf = Buffer.from(payload);
      const nonce = buf.subarray(0, TUNNEL_NONCE_BYTES);
      const tag = buf.subarray(buf.length - TUNNEL_TAG_BYTES);
      const body = buf.subarray(
        TUNNEL_NONCE_BYTES,
        buf.length - TUNNEL_TAG_BYTES,
      );
      const decipher = createDecipheriv("aes-256-gcm", this.key, nonce);
      decipher.setAAD(this.aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(body), decipher.final()]);
      const dataLength = plain.readUInt32BE(0);
      if (dataLength > plain.length - 4) throw new RelayError("frame_failed");
      const data = plain.subarray(4, 4 + dataLength);
      this.push(data);
    } catch {
      this.failTunnel();
    }
  }

  private failTunnel(): void {
    if (this.closedTunnel) return;
    this.closedTunnel = true;
    try {
      this.onTunnelError();
    } catch {
      // Ignore callback errors.
    }
    this.destroy();
  }

  closeTunnel(): void {
    if (this.closedTunnel) return;
    this.closedTunnel = true;
    try {
      this.push(null);
    } catch {
      // Already ended.
    }
    this.destroy();
  }
}

// ---------------------------------------------------------------------------
// E2E hello over relay data frames (raw padded, public keys only)
// ---------------------------------------------------------------------------

function encodeRawHello(hello: HelloFields): Buffer {
  const json = Buffer.from(JSON.stringify(hello), "utf8");
  if (json.length > RELAY_HELLO_BYTES - 4) throw new RelayError("bad_hello");
  const out = Buffer.alloc(RELAY_HELLO_BYTES);
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  return out;
}

function decodeRawHello(payload: Uint8Array): Record<string, unknown> {
  if (payload.length !== RELAY_HELLO_BYTES) throw new RelayError("bad_hello");
  const buf = Buffer.from(payload);
  const length = buf.readUInt32BE(0);
  if (length === 0 || length > RELAY_HELLO_BYTES - 4)
    throw new RelayError("bad_hello");
  try {
    const parsed = JSON.parse(
      buf.subarray(4, 4 + length).toString("utf8"),
    ) as unknown;
    if (!isRecord(parsed)) throw new Error("shape");
    return parsed;
  } catch {
    throw new RelayError("bad_hello");
  }
}

// ---------------------------------------------------------------------------
// Relay clients (host and worker endpoints)
// ---------------------------------------------------------------------------

async function connectRelayTls(options: {
  host: string;
  port: number;
  relayCertPem: string;
  timeoutMs?: number;
}): Promise<TLSSocket> {
  const timeoutMs = options.timeoutMs ?? RELAY_PEER_TIMEOUT_MS;
  let expectedKey: string;
  try {
    expectedKey = certificatePublicKey(options.relayCertPem);
  } catch {
    throw new RelayError("handshake_failed");
  }
  const socket = tlsConnect({
    host: options.host,
    port: options.port,
    ca: [options.relayCertPem],
    rejectUnauthorized: true,
    minVersion: TLS_VERSION,
    maxVersion: TLS_VERSION,
    servername: "mars-base-relay",
    checkServerIdentity: (_hostname, cert) => {
      if (!cert?.raw) return new Error("certificate_invalid");
      try {
        const presented = new X509Certificate(cert.raw);
        const spki = Buffer.from(
          presented.publicKey.export({ type: "spki", format: "der" }) as Buffer,
        ).toString("base64url");
        if (spki !== expectedKey) return new Error("certificate_invalid");
      } catch {
        return new Error("certificate_invalid");
      }
      return undefined;
    },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new RelayError("handshake_failed"));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("secureConnect", onSecure);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onSecure = () => {
      cleanup();
      const protocol = socket.getProtocol?.() ?? "";
      if (protocol !== TLS_VERSION) {
        socket.destroy();
        reject(new RelayError("handshake_failed"));
        return;
      }
      resolve();
    };
    const onError = () => {
      cleanup();
      socket.destroy();
      reject(new RelayError("handshake_failed"));
    };
    const onClose = () => {
      cleanup();
      reject(new RelayError("handshake_failed"));
    };
    socket.once("secureConnect", onSecure);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
  return socket;
}

export interface RelayPeerOptions {
  role: "host" | "worker";
  relayHost: string;
  relayPort: number;
  relayCertPem: string;
  ticket: RelayTicket;
  identityPublicKey: string;
  identityPrivateKey: string;
  expectedPeerPublicKey: string;
  expectedBaseId: string;
  timeoutMs?: number;
  issuer?: RelayTicketIssuer;
  onControl?: (frame: ControlFrame) => void;
  onChunk?: (chunk: ReceivedChunk) => void;
  onClose?: () => void;
  onError?: (error: RelayError) => void;
}

/**
 * One end-to-end relayed channel endpoint (host or worker). The relay only
 * forwards padded AEAD buckets; all control frames and chunks are sealed by
 * FrameChannel inside the relay tunnel.
 */
export class RelayPeer {
  readonly role: "host" | "worker";
  readonly baseId: string;
  readonly channelId: string;
  sessionId = "";
  private readonly options: RelayPeerOptions;
  private readonly socket: TLSSocket;
  private readonly wire: RelayWire;
  private tunnel: RelayTunnel | null = null;
  private channel: FrameChannel | null = null;
  private closed = false;
  private paired = false;
  private pairedResolve: (() => void) | null = null;
  private pairedReject: ((error: RelayError) => void) | null = null;
  private readonly rawQueue: Array<Record<string, unknown>> = [];
  private rawWaiter:
    | ((message: Record<string, unknown> | null, error?: RelayError) => void)
    | null = null;
  private inHello = false;

  private constructor(
    options: RelayPeerOptions,
    socket: TLSSocket,
    wire: RelayWire,
  ) {
    this.options = options;
    this.role = options.role;
    this.baseId = options.ticket.base_id;
    this.channelId = options.ticket.channel_id;
    this.socket = socket;
    this.wire = wire;
  }

  static async connect(options: RelayPeerOptions): Promise<RelayPeer> {
    if (!BASE_ID_RE.test(options.expectedBaseId))
      throw new RelayError("invalid_config");
    if (options.ticket.base_id !== options.expectedBaseId)
      throw new RelayError("invalid_ticket");
    if (
      options.role === "worker" &&
      options.ticket.host_public_key !== options.expectedPeerPublicKey
    ) {
      // The ticket host key must match the stored host key before connecting.
      throw new RelayError("host_not_allowed");
    }
    const socket = await connectRelayTls({
      host: options.relayHost,
      port: options.relayPort,
      relayCertPem: options.relayCertPem,
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    let peer: RelayPeer | null = null;
    const wire = new RelayWire(socket, {
      onMessage: (message) => peer?.handleMessage(message),
      onClose: () => peer?.handleWireClose(),
      onProtocolError: () => peer?.fail(new RelayError("bad_message")),
    });
    peer = new RelayPeer(options, socket, wire);
    const timeoutMs = options.timeoutMs ?? RELAY_PEER_TIMEOUT_MS;
    try {
      wire.send({ t: "open", role: options.role, ticket: options.ticket });
      await peer.waitPaired(timeoutMs);
      await peer.runHelloExchange(timeoutMs);
      peer.setupTunnel();
      return peer;
    } catch (error) {
      const relayError =
        error instanceof RelayError ? error : new RelayError("bad_hello");
      peer.fail(relayError, true);
      throw relayError;
    }
  }

  private handleMessage(message: unknown): void {
    if (!isRecord(message)) {
      this.fail(new RelayError("bad_message"));
      return;
    }
    if (message.t === "error") {
      const code =
        typeof message.code === "string" &&
        Object.hasOwn(RELAY_ERROR_MESSAGES, message.code)
          ? (message.code as RelayErrorCode)
          : "bad_message";
      this.fail(new RelayError(code));
      return;
    }
    if (message.t === "closed") {
      this.fail(new RelayError("peer_closed"));
      return;
    }
    if (!this.paired) {
      if (message.t !== "paired") {
        this.fail(new RelayError("bad_message"));
        return;
      }
      this.paired = true;
      const resolve = this.pairedResolve;
      this.pairedResolve = null;
      this.pairedReject = null;
      resolve?.();
      return;
    }
    if (message.t !== "data") {
      this.fail(new RelayError("bad_message"));
      return;
    }
    const payload = message.p;
    if (!(payload instanceof Uint8Array)) {
      this.fail(new RelayError("bad_message"));
      return;
    }
    if (this.tunnel) {
      this.tunnel.receive(payload);
      return;
    }
    if (!this.inHello) {
      this.fail(new RelayError("bad_hello"));
      return;
    }
    let hello: Record<string, unknown>;
    try {
      hello = decodeRawHello(payload);
    } catch {
      this.fail(new RelayError("bad_hello"));
      return;
    }
    if (this.rawWaiter) {
      const waiter = this.rawWaiter;
      this.rawWaiter = null;
      waiter(hello);
    } else {
      this.rawQueue.push(hello);
    }
  }

  private handleWireClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectWaiters(new RelayError("peer_closed"));
    try {
      this.channel?.destroy();
      this.tunnel?.closeTunnel();
    } catch {
      // Already closed.
    }
    try {
      this.options.onClose?.();
    } catch {
      // Ignore callback errors.
    }
  }

  private rejectWaiters(error: RelayError): void {
    const pairedReject = this.pairedReject;
    this.pairedResolve = null;
    this.pairedReject = null;
    pairedReject?.(error);
    const rawWaiter = this.rawWaiter;
    this.rawWaiter = null;
    rawWaiter?.(null, error);
  }

  private fail(error: RelayError, silent = false): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectWaiters(error);
    const channel = this.channel;
    const tunnel = this.tunnel;
    this.channel = null;
    this.tunnel = null;
    try {
      channel?.destroy();
      tunnel?.closeTunnel();
      this.wire.destroy();
      this.socket.destroy();
    } catch {
      // Already closed.
    }
    if (!silent) {
      try {
        this.options.onError?.(error);
      } catch {
        // Ignore callback errors.
      }
    }
    try {
      this.options.onClose?.();
    } catch {
      // Ignore callback errors.
    }
  }

  private waitPaired(timeoutMs: number): Promise<void> {
    if (this.paired) return Promise.resolve();
    if (this.closed) return Promise.reject(new RelayError("peer_closed"));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pairedResolve === onPaired) {
          this.pairedResolve = null;
          this.pairedReject = null;
          reject(new RelayError("channel_closed"));
        }
      }, timeoutMs);
      timer.unref?.();
      const onPaired = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pairedResolve = onPaired;
      this.pairedReject = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
  }

  private nextRawHello(timeoutMs: number): Promise<Record<string, unknown>> {
    const buffered = this.rawQueue.shift();
    if (buffered) return Promise.resolve(buffered);
    if (this.closed) return Promise.reject(new RelayError("peer_closed"));
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = this.rawWaiter;
        this.rawWaiter = null;
        if (waiter) waiter(null, new RelayError("channel_closed"));
      }, timeoutMs);
      timer.unref?.();
      this.rawWaiter = (message, error) => {
        clearTimeout(timer);
        if (message === null) reject(error ?? new RelayError("peer_closed"));
        else resolve(message);
      };
    });
  }

  private async runHelloExchange(timeoutMs: number): Promise<void> {
    this.inHello = true;
    const baseId = this.baseId;
    if (this.role === "host") {
      this.sessionId = randomBytes(16).toString("hex");
      const agreement = generateAgreementKeyPair();
      const hello = createHello({
        role: "host",
        baseId,
        sessionId: this.sessionId,
        identityPrivateKey: this.options.identityPrivateKey,
        agreementPublicKey: agreement.publicKey,
      });
      this.wire.send({ t: "data", p: encodeRawHello(hello) });
      const remoteHello = await this.nextRawHello(timeoutMs);
      if (
        !verifyHello({
          frame: remoteHello,
          role: "worker",
          expectedBaseId: baseId,
          expectedSessionId: this.sessionId,
          expectedIdentityPublicKey: this.options.expectedPeerPublicKey,
        })
      ) {
        throw new RelayError("bad_hello");
      }
      this.finishHello(agreement.privateKey, remoteHello);
      return;
    }
    const hostHello = await this.nextRawHello(timeoutMs);
    if (
      !verifyHello({
        frame: hostHello,
        role: "host",
        expectedBaseId: baseId,
        expectedIdentityPublicKey: this.options.expectedPeerPublicKey,
      })
    ) {
      throw new RelayError("bad_hello");
    }
    this.sessionId = hostHello.session_id as string;
    const agreement = generateAgreementKeyPair();
    const hello = createHello({
      role: "worker",
      baseId,
      sessionId: this.sessionId,
      identityPrivateKey: this.options.identityPrivateKey,
      agreementPublicKey: agreement.publicKey,
    });
    this.wire.send({ t: "data", p: encodeRawHello(hello) });
    this.finishHello(agreement.privateKey, hostHello);
  }

  private pendingKeys: { frameKey: string; tunnelKey: string } | null = null;

  private finishHello(
    localAgreementPrivateKey: string,
    remoteHello: Record<string, unknown>,
  ): void {
    let shared: Buffer;
    try {
      shared = x25519SharedSecret(
        localAgreementPrivateKey,
        remoteHello.agreement_public_key as string,
      );
    } catch {
      throw new RelayError("bad_hello");
    }
    const frameKey = deriveSessionKey({
      sharedSecret: shared,
      sessionId: this.sessionId,
      baseId: this.baseId,
    });
    const tunnelKey = deriveSessionKey({
      sharedSecret: shared,
      sessionId: `${this.sessionId}:relay-tunnel`,
      baseId: this.baseId,
    });
    this.pendingKeys = { frameKey, tunnelKey };
  }

  private setupTunnel(): void {
    const keys = this.pendingKeys;
    this.pendingKeys = null;
    if (!keys) throw new RelayError("bad_hello");
    this.inHello = false;
    const tunnel = new RelayTunnel({
      tunnelKey: keys.tunnelKey,
      sessionId: this.sessionId,
      baseId: this.baseId,
      sendFrame: (payload) => {
        if (this.closed) return;
        this.wire.send({ t: "data", p: payload });
      },
      onTunnelError: () => {
        this.fail(new RelayError("frame_failed"));
      },
    });
    this.tunnel = tunnel;
    const channel = new FrameChannel({
      stream: tunnel,
      role: this.role,
      onControl: (frame) => {
        this.options.onControl?.(frame);
      },
      onChunk: (chunk) => {
        this.options.onChunk?.(chunk);
      },
      onError: () => {
        this.fail(new RelayError("frame_failed"));
      },
      onClose: () => {
        if (!this.closed) {
          this.closed = true;
          try {
            this.wire.destroy();
            this.socket.destroy();
          } catch {
            // Already closed.
          }
          try {
            this.options.onClose?.();
          } catch {
            // Ignore callback errors.
          }
        }
      },
    });
    this.channel = channel;
    channel.enableSession(this.sessionId, keys.frameKey);
  }

  sendControl(input: Parameters<FrameChannel["sendControl"]>[0]): number {
    if (!this.channel || this.closed) throw new RelayError("channel_closed");
    try {
      return this.channel.sendControl(input);
    } catch {
      throw new RelayError("channel_closed");
    }
  }

  sendChunk(input: Parameters<FrameChannel["sendChunk"]>[0]): number {
    if (!this.channel || this.closed) throw new RelayError("channel_closed");
    try {
      return this.channel.sendChunk(input);
    } catch {
      throw new RelayError("channel_closed");
    }
  }

  /** Host only: send a signed revoke notice to the relay and stop ticket issue. */
  revokeBase(baseId: string): void {
    if (this.role !== "host") throw new RelayError("invalid_config");
    this.options.issuer?.revoke(baseId);
    const transcript = relayRevokeTranscript(
      baseId,
      this.options.identityPublicKey,
    );
    const signature = signWithIdentity(
      this.options.identityPrivateKey,
      transcript,
    );
    this.wire.send({
      t: "revoke",
      base_id: baseId,
      host_public_key: this.options.identityPublicKey,
      signature,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectWaiters(new RelayError("peer_closed"));
    const channel = this.channel;
    const tunnel = this.tunnel;
    this.channel = null;
    this.tunnel = null;
    try {
      channel?.destroy();
      tunnel?.closeTunnel();
      this.wire.destroy();
      this.socket.destroy();
    } catch {
      // Already closed.
    }
    try {
      this.options.onClose?.();
    } catch {
      // Ignore callback errors.
    }
  }
}
