/**
 * Bases TLS transport (B1/B2): TLS 1.3 only, pinned Ed25519 host identity,
 * mutual TLS with host-signed per-Base client certificates, and a small X.509
 * builder that uses built-ins only.
 *
 * The host certificate is self-signed and carries the host's Ed25519 identity
 * public key in SubjectPublicKeyInfo. Its SPKI hash is the pin shown in the
 * join line. A worker fetches the public certificate, checks the SPKI against
 * the pin, and only then opens TLS 1.3 to it with that certificate as the
 * trust anchor (`rejectUnauthorized: true`, pin also checked in
 * `checkServerIdentity`). Nothing secret is sent before both checks pass.
 *
 * Connection modes are selected by a short line before the TLS handshake:
 * `MARS-CERT` (public certificate fetch), `MARS-PAIR` (server-authenticated
 * TLS 1.3 for pairing) and `MARS-SESSION` (mutual TLS 1.3 with a per-Base
 * client certificate). The line carries no secret.
 */
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import {
  createServer,
  connect as netConnect,
  type Server,
  type Socket,
} from "node:net";
import {
  createSecureContext,
  TLSSocket,
  connect as tlsConnect,
  createServer as tlsCreateServer,
} from "node:tls";
import {
  BasePairingError,
  type HostIdentity,
  hostPin,
  verifyHostPin,
} from "./pairing";

export const TLS_VERSION = "TLSv1.3";
export const PREAMBLE_CERT = "MARS-CERT";
export const PREAMBLE_PAIR = "MARS-PAIR";
export const PREAMBLE_SESSION = "MARS-SESSION";
const PREAMBLE_OK = "MARS-OK";
const PREAMBLE_MAX_BYTES = 32;
const CERT_FETCH_MAX_BYTES = 32 * 1024;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const CLIENT_CERT_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const HOST_CERT_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Errors (fixed strings; never echo keys, certificates or raw paths)
// ---------------------------------------------------------------------------

export type TransportErrorCode =
  | "host_pin_mismatch"
  | "host_key_changed"
  | "invalid_pin"
  | "tls_required"
  | "tls_version"
  | "handshake_failed"
  | "handshake_timeout"
  | "bad_preamble"
  | "certificate_invalid"
  | "client_cert_rejected"
  | "listener_failed";

export const TRANSPORT_ERROR_MESSAGES: Record<TransportErrorCode, string> = {
  host_pin_mismatch: "Host key does not match the pin. Nothing was shared.",
  host_key_changed: "Host key changed. Pair this Base again.",
  invalid_pin: "The pin is not valid.",
  tls_required: "A TLS 1.3 connection is required.",
  tls_version: "TLS 1.3 is required.",
  handshake_failed: "The secure connection could not be established.",
  handshake_timeout: "The secure connection timed out.",
  bad_preamble: "The host did not answer as a MARS Base host.",
  certificate_invalid: "The host certificate is not valid.",
  client_cert_rejected: "The Base certificate was rejected.",
  listener_failed: "The Base host listener could not start.",
};

export class BaseTransportError extends Error {
  constructor(readonly code: TransportErrorCode) {
    super(TRANSPORT_ERROR_MESSAGES[code]);
    this.name = "BaseTransportError";
  }
}

// ---------------------------------------------------------------------------
// Minimal DER builder for Ed25519 X.509 certificates (built-ins only)
// ---------------------------------------------------------------------------

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(parts));
}

function derSet(...parts: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(parts));
}

function derInt(value: number | Buffer): Buffer {
  let bytes = typeof value === "number" ? Buffer.from([value]) : value;
  if ((bytes[0] ?? 0) & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return derTlv(0x02, bytes);
}

function derOid(hex: string): Buffer {
  return derTlv(0x06, Buffer.from(hex, "hex"));
}

function derUtf8(value: string): Buffer {
  return derTlv(0x0c, Buffer.from(value, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const text = `${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`;
  return derTlv(0x17, Buffer.from(text, "ascii"));
}

function derBool(value: boolean): Buffer {
  return derTlv(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTlv(0x04, bytes);
}

function ed25519Algorithm(): Buffer {
  // OID 1.3.101.112 (id-Ed25519)
  return derSeq(derOid("2b6570"));
}

function commonName(value: string): Buffer {
  // OID 2.5.4.3 (commonName)
  return derSeq(derSet(derSeq(derOid("550403"), derUtf8(value))));
}

function pemEncode(der: Buffer, label: string): string {
  const body = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${body.join("\n")}\n-----END ${label}-----\n`;
}

function pemDecode(pem: string, label: string): Buffer {
  const begin = `-----BEGIN ${label}-----`;
  const end = `-----END ${label}-----`;
  const start = pem.indexOf(begin);
  const finish = pem.indexOf(end);
  if (start < 0 || finish < 0 || finish <= start) {
    throw new BaseTransportError("certificate_invalid");
  }
  const base64 = pem.slice(start + begin.length, finish).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(base64)) {
    throw new BaseTransportError("certificate_invalid");
  }
  return Buffer.from(base64, "base64");
}

function spkiDerFromBase64Url(publicKey: string): Buffer {
  const der = Buffer.from(publicKey, "base64url");
  if (der.length !== 44) throw new BasePairingError("invalid_key");
  return der;
}

function pkcs8DerFromBase64Url(privateKey: string): Buffer {
  const der = Buffer.from(privateKey, "base64url");
  if (der.length < 32) throw new BasePairingError("invalid_key");
  return der;
}

interface CertificateInput {
  subjectCommonName: string;
  subjectSpkiDer: Buffer;
  issuerCommonName: string;
  issuerPrivateKeyPem: string;
  isCa: boolean;
  clientAuth?: boolean;
  notBefore: Date;
  notAfter: Date;
  serial: Buffer;
}

function buildX509Der(input: CertificateInput): Buffer {
  const extensions: Buffer[] = [];
  // basicConstraints (OID 2.5.29.19), critical.
  extensions.push(
    derSeq(
      derOid("551d13"),
      derBool(true),
      derOctetString(derSeq(derBool(input.isCa))),
    ),
  );
  // keyUsage (OID 2.5.29.15), critical: digitalSignature (+ keyCertSign for CA).
  const keyUsage = input.isCa ? Buffer.from([0x84]) : Buffer.from([0x80]);
  extensions.push(
    derSeq(
      derOid("551d0f"),
      derBool(true),
      derOctetString(derBitString(keyUsage, input.isCa ? 2 : 7)),
    ),
  );
  if (input.clientAuth) {
    // extKeyUsage (OID 2.5.29.37) with id-kp-clientAuth (1.3.6.1.5.5.7.3.2).
    extensions.push(
      derSeq(
        derOid("551d25"),
        derOctetString(derSeq(derOid("2b06010505070302"))),
      ),
    );
  }
  const tbs = derSeq(
    derTlv(0xa0, derInt(2)),
    derInt(input.serial),
    ed25519Algorithm(),
    commonName(input.issuerCommonName),
    derSeq(derUtcTime(input.notBefore), derUtcTime(input.notAfter)),
    commonName(input.subjectCommonName),
    // SubjectPublicKeyInfo is already a DER SEQUENCE.
    input.subjectSpkiDer,
    derTlv(0xa3, derSeq(...extensions)),
  );
  const issuerKey = createPrivateKey({
    key: pemDecode(input.issuerPrivateKeyPem, "PRIVATE KEY"),
    format: "der",
    type: "pkcs8",
  });
  const signature = sign(null, tbs, issuerKey);
  return derSeq(tbs, ed25519Algorithm(), derBitString(signature));
}

function newSerial(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] ?? 0) & 0x7f || 0x01;
  return bytes;
}

// ---------------------------------------------------------------------------
// Host, client and relay certificates
// ---------------------------------------------------------------------------

export interface HostCertificate {
  certPem: string;
  keyPem: string;
  /** SPKI DER base64url, equal to the host identity public key. */
  hostPublicKey: string;
  /** Pin over the certificate SPKI (must equal the identity pin). */
  pin: string;
}

/** Make the self-signed host certificate from the long-lived host identity. */
export function createHostCertificate(
  identity: HostIdentity,
  options: { now?: number; ttlMs?: number; serial?: Buffer } = {},
): HostCertificate {
  let spki: Buffer;
  let privateKeyDer: Buffer;
  try {
    spki = spkiDerFromBase64Url(identity.publicKey);
    privateKeyDer = pkcs8DerFromBase64Url(identity.privateKey);
  } catch {
    throw new BasePairingError("invalid_key");
  }
  if (identity.pin !== hostPin(identity.publicKey)) {
    throw new BasePairingError("invalid_key");
  }
  const now = options.now ?? Date.now();
  const keyPem = pemEncode(privateKeyDer, "PRIVATE KEY");
  const der = buildX509Der({
    subjectCommonName: "mars-base-host",
    subjectSpkiDer: spki,
    issuerCommonName: "mars-base-host",
    issuerPrivateKeyPem: keyPem,
    isCa: true,
    notBefore: new Date(now - CLOCK_SKEW_MS),
    notAfter: new Date(now + (options.ttlMs ?? HOST_CERT_TTL_MS)),
    serial: options.serial ?? newSerial(),
  });
  const certPem = pemEncode(der, "CERTIFICATE");
  const pin = certificatePinFromPem(certPem);
  if (pin !== identity.pin) throw new BaseTransportError("certificate_invalid");
  return { certPem, keyPem, hostPublicKey: identity.publicKey, pin };
}

export interface ClientCertificate {
  baseId: string;
  certPem: string;
  /** Private key PEM. Never log, store in a record or send in argv. */
  keyPem: string;
  serial: string;
  subject: string;
  notBefore: number;
  expiresAt: number;
}

/** Issue one per-Base client certificate and key, signed by the host identity. */
export function createClientCertificate(options: {
  hostIdentity: HostIdentity;
  hostKeyPem: string;
  baseId: string;
  now?: number;
  ttlMs?: number;
  serial?: Buffer;
}): ClientCertificate {
  if (!/^[A-Za-z0-9_-]{3,48}$/.test(options.baseId)) {
    throw new BaseTransportError("certificate_invalid");
  }
  const now = options.now ?? Date.now();
  const ttl = options.ttlMs ?? CLIENT_CERT_TTL_MS;
  const pair = generateKeyPairSync("ed25519");
  const spki = Buffer.from(
    pair.publicKey.export({ type: "spki", format: "der" }) as Buffer,
  );
  const keyPem = pair.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const serialBytes = options.serial ?? newSerial();
  const der = buildX509Der({
    subjectCommonName: `mars-base-client:${options.baseId}`,
    subjectSpkiDer: spki,
    issuerCommonName: "mars-base-host",
    issuerPrivateKeyPem: options.hostKeyPem,
    isCa: false,
    clientAuth: true,
    notBefore: new Date(now - CLOCK_SKEW_MS),
    notAfter: new Date(now + ttl),
    serial: serialBytes,
  });
  const certPem = pemEncode(der, "CERTIFICATE");
  return {
    baseId: options.baseId,
    certPem,
    keyPem,
    serial: serialBytes.toString("hex"),
    subject: `mars-base-client:${options.baseId}`,
    notBefore: now - CLOCK_SKEW_MS,
    expiresAt: now + ttl,
  };
}

/** Make a self-signed Ed25519 certificate for a relay or test server. */
export function createSelfSignedCertificate(options: {
  commonName: string;
  now?: number;
  ttlMs?: number;
}): { certPem: string; keyPem: string; publicKey: string; pin: string } {
  const pair = generateKeyPairSync("ed25519");
  const spkiDer = Buffer.from(
    pair.publicKey.export({ type: "spki", format: "der" }) as Buffer,
  );
  const keyPem = pair.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const now = options.now ?? Date.now();
  const der = buildX509Der({
    subjectCommonName: options.commonName,
    subjectSpkiDer: spkiDer,
    issuerCommonName: options.commonName,
    issuerPrivateKeyPem: keyPem,
    isCa: true,
    notBefore: new Date(now - CLOCK_SKEW_MS),
    notAfter: new Date(now + (options.ttlMs ?? HOST_CERT_TTL_MS)),
    serial: newSerial(),
  });
  const certPem = pemEncode(der, "CERTIFICATE");
  const publicKey = spkiDer.toString("base64url");
  return { certPem, keyPem, publicKey, pin: hostPin(publicKey) };
}

/** SPKI base64url of the Ed25519 key in a PEM certificate. */
export function certificatePublicKey(certPem: string): string {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    throw new BaseTransportError("certificate_invalid");
  }
  if (cert.publicKey.asymmetricKeyType !== "ed25519") {
    throw new BaseTransportError("certificate_invalid");
  }
  const spki = Buffer.from(
    cert.publicKey.export({ type: "spki", format: "der" }) as Buffer,
  );
  return spki.toString("base64url");
}

/** Pin of the certificate SPKI: the first 128 bits of SHA-256, 8x4 hex. */
export function certificatePinFromPem(certPem: string): string {
  return hostPin(certificatePublicKey(certPem));
}

/** True when the certificate SPKI matches the pin. */
export function verifyCertificatePin(certPem: string, pin: string): boolean {
  try {
    return verifyHostPin(certificatePublicKey(certPem), pin);
  } catch {
    return false;
  }
}

/** SHA-256 fingerprint of a certificate (DER), hex. */
export function certificateFingerprint(certPem: string): string {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    throw new BaseTransportError("certificate_invalid");
  }
  return createHash("sha256").update(cert.raw).digest("hex");
}

// ---------------------------------------------------------------------------
// Raw preamble and TLS client helpers
// ---------------------------------------------------------------------------

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  code: TransportErrorCode,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BaseTransportError(code)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function readLine(socket: Socket, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onError = () => {
      cleanup();
      reject(new BaseTransportError("bad_preamble"));
    };
    const onClose = () => {
      cleanup();
      reject(new BaseTransportError("bad_preamble"));
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      if (buffer.length > maxBytes) {
        cleanup();
        reject(new BaseTransportError("bad_preamble"));
        return;
      }
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        cleanup();
        resolve(buffer.slice(0, index));
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function readUntilClose(socket: Socket, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
    };
    const onError = () => {
      cleanup();
      reject(new BaseTransportError("bad_preamble"));
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        cleanup();
        socket.destroy();
        reject(new BaseTransportError("handshake_failed"));
        return;
      }
      chunks.push(chunk);
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("end", () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("close", () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function rawConnect(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<Socket> {
  return withTimeout(
    new Promise<Socket>((resolve, reject) => {
      const socket = netConnect({ host, port });
      const onError = () => {
        cleanup();
        socket.destroy();
        reject(new BaseTransportError("handshake_failed"));
      };
      const onConnect = () => {
        cleanup();
        socket.setNoDelay(true);
        resolve(socket);
      };
      const cleanup = () => {
        socket.off("error", onError);
        socket.off("connect", onConnect);
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    }),
    timeoutMs,
    "handshake_timeout",
  );
}

/**
 * Fetch the host's public certificate over the `MARS-CERT` preamble. The
 * certificate is public; no secret is sent. A wrong pin stops before any
 * pairing frame.
 */
export async function fetchHostCertificate(options: {
  host: string;
  port: number;
  timeoutMs?: number;
}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const socket = await rawConnect(options.host, options.port, timeoutMs);
  try {
    socket.write(`${PREAMBLE_CERT}\n`);
    const pem = await withTimeout(
      readUntilClose(socket, CERT_FETCH_MAX_BYTES),
      timeoutMs,
      "handshake_timeout",
    );
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
      throw new BaseTransportError("certificate_invalid");
    }
    return pem;
  } finally {
    socket.destroy();
  }
}

export interface PinnedTlsConnection {
  socket: TLSSocket;
  /** Host certificate PEM used as the trust anchor. */
  hostCertPem: string;
  /** Host identity public key (SPKI DER base64url). */
  hostPublicKey: string;
  /** Host pin that matched. */
  pin: string;
  protocol: string;
}

/**
 * Connect to the host for pairing: fetch the certificate, verify the pin,
 * then run TLS 1.3 with that certificate as the trust anchor and the pin
 * checked again inside `checkServerIdentity`. On a mismatch nothing except
 * the public certificate request is sent.
 */
export async function connectPinnedTls(options: {
  host: string;
  port: number;
  pin: string;
  timeoutMs?: number;
}): Promise<PinnedTlsConnection> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  if (!/^[0-9a-f]{4}(?:-[0-9a-f]{4}){7}$/.test(options.pin)) {
    throw new BaseTransportError("invalid_pin");
  }
  const hostCertPem = await fetchHostCertificate({
    host: options.host,
    port: options.port,
    timeoutMs,
  });
  const hostPublicKey = certificatePublicKey(hostCertPem);
  if (!verifyHostPin(hostPublicKey, options.pin)) {
    throw new BaseTransportError("host_pin_mismatch");
  }
  const raw = await rawConnect(options.host, options.port, timeoutMs);
  let tlsSock: TLSSocket | undefined;
  try {
    raw.write(`${PREAMBLE_PAIR}\n`);
    const ack = await withTimeout(
      readLine(raw, PREAMBLE_MAX_BYTES),
      timeoutMs,
      "handshake_timeout",
    );
    if (ack !== PREAMBLE_OK) throw new BaseTransportError("bad_preamble");
    raw.removeAllListeners("data");
    tlsSock = tlsConnect({
      socket: raw,
      ca: [hostCertPem],
      rejectUnauthorized: true,
      minVersion: TLS_VERSION,
      maxVersion: TLS_VERSION,
      servername: "mars-base-host",
      checkServerIdentity: (_hostname, cert) => {
        if (!cert?.raw) return new Error("certificate_invalid");
        const presented = new X509Certificate(cert.raw);
        const spki = Buffer.from(
          presented.publicKey.export({ type: "spki", format: "der" }) as Buffer,
        );
        if (spki.toString("base64url") !== hostPublicKey) {
          return new Error(TRANSPORT_ERROR_MESSAGES.certificate_invalid);
        }
        if (!verifyHostPin(hostPublicKey, options.pin)) {
          return new Error(TRANSPORT_ERROR_MESSAGES.host_pin_mismatch);
        }
        return undefined;
      },
    });
    await waitForSecure(tlsSock, timeoutMs);
    const protocol = tlsSock.getProtocol?.() ?? "";
    if (protocol !== TLS_VERSION) {
      tlsSock.destroy();
      throw new BaseTransportError("tls_version");
    }
    return {
      socket: tlsSock,
      hostCertPem,
      hostPublicKey,
      pin: options.pin,
      protocol,
    };
  } catch (error) {
    raw.destroy();
    tlsSock?.destroy();
    if (error instanceof BaseTransportError) throw error;
    throw new BaseTransportError("handshake_failed");
  }
}

function waitForSecure(socket: TLSSocket, timeoutMs: number): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        socket.off("secureConnect", onSecure);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      const onSecure = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new BaseTransportError("handshake_failed"));
      };
      const onClose = () => {
        cleanup();
        reject(new BaseTransportError("handshake_failed"));
      };
      socket.once("secureConnect", onSecure);
      socket.once("error", onError);
      socket.once("close", onClose);
    }),
    timeoutMs,
    "handshake_timeout",
  );
}

/**
 * Reconnect with mutual TLS 1.3 using the per-Base client certificate. The
 * certificate and stored host key are verified before any frame is sent.
 */
export async function connectMutualTls(options: {
  host: string;
  port: number;
  hostCertPem: string;
  hostPublicKey: string;
  clientCertPem: string;
  clientKeyPem: string;
  timeoutMs?: number;
}): Promise<PinnedTlsConnection> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  let expectedPublicKey: string;
  try {
    expectedPublicKey = certificatePublicKey(options.hostCertPem);
  } catch {
    throw new BaseTransportError("certificate_invalid");
  }
  if (expectedPublicKey !== options.hostPublicKey) {
    throw new BaseTransportError("host_key_changed");
  }
  const raw = await rawConnect(options.host, options.port, timeoutMs);
  let tlsSock: TLSSocket | undefined;
  try {
    raw.write(`${PREAMBLE_SESSION}\n`);
    const ack = await withTimeout(
      readLine(raw, PREAMBLE_MAX_BYTES),
      timeoutMs,
      "handshake_timeout",
    );
    if (ack !== PREAMBLE_OK) throw new BaseTransportError("bad_preamble");
    raw.removeAllListeners("data");
    tlsSock = tlsConnect({
      socket: raw,
      ca: [options.hostCertPem],
      cert: options.clientCertPem,
      key: options.clientKeyPem,
      rejectUnauthorized: true,
      minVersion: TLS_VERSION,
      maxVersion: TLS_VERSION,
      servername: "mars-base-host",
      checkServerIdentity: (_hostname, cert) => {
        if (!cert?.raw) return new Error("certificate_invalid");
        const presented = new X509Certificate(cert.raw);
        const spki = Buffer.from(
          presented.publicKey.export({ type: "spki", format: "der" }) as Buffer,
        );
        const actual = spki.toString("base64url");
        if (actual !== options.hostPublicKey) {
          return new Error(TRANSPORT_ERROR_MESSAGES.host_key_changed);
        }
        return undefined;
      },
    });
    await waitForSecure(tlsSock, timeoutMs);
    const protocol = tlsSock.getProtocol?.() ?? "";
    if (protocol !== TLS_VERSION) {
      tlsSock.destroy();
      throw new BaseTransportError("tls_version");
    }
    return {
      socket: tlsSock,
      hostCertPem: options.hostCertPem,
      hostPublicKey: options.hostPublicKey,
      pin: certificatePinFromPem(options.hostCertPem),
      protocol,
    };
  } catch (error) {
    raw.destroy();
    tlsSock?.destroy();
    if (error instanceof BaseTransportError) throw error;
    const message = error instanceof Error ? error.message : "";
    if (message.includes(TRANSPORT_ERROR_MESSAGES.host_key_changed)) {
      throw new BaseTransportError("host_key_changed");
    }
    if (message.includes("certificate") || message.includes("alert")) {
      throw new BaseTransportError("tls_required");
    }
    throw new BaseTransportError("handshake_failed");
  }
}

// ---------------------------------------------------------------------------
// Host listener: certificate fetch, pairing TLS and mutual-TLS sessions
// ---------------------------------------------------------------------------

export interface ClientCertInfo {
  subject: string;
  commonName: string;
  serialNumber: string;
  validTo: string;
  fingerprint: string;
  rawDer: Buffer;
}

export interface HostListenerOptions {
  host: string;
  port: number;
  identity: HostIdentity;
  hostCertificate: HostCertificate;
  /** Return true when this client certificate belongs to an active Base. */
  authorizeClient?: (info: ClientCertInfo) => boolean;
  onPairConnection: (socket: TLSSocket) => void;
  onSessionConnection: (socket: TLSSocket, info: ClientCertInfo) => void;
  onReject?: (reason: "bad_preamble" | "client_cert" | "tls_error") => void;
}

export class HostTlsListener {
  private readonly options: HostListenerOptions;
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly pairContext: ReturnType<typeof createSecureContext>;
  private readonly sessionContext: ReturnType<typeof createSecureContext>;
  private listeningPort: number | null = null;

  constructor(options: HostListenerOptions) {
    this.options = options;
    this.pairContext = createSecureContext({
      key: options.hostCertificate.keyPem,
      cert: options.hostCertificate.certPem,
      minVersion: TLS_VERSION,
      maxVersion: TLS_VERSION,
    });
    this.sessionContext = createSecureContext({
      key: options.hostCertificate.keyPem,
      cert: options.hostCertificate.certPem,
      minVersion: TLS_VERSION,
      maxVersion: TLS_VERSION,
      ca: [options.hostCertificate.certPem],
    });
  }

  get port(): number {
    if (this.listeningPort === null) {
      throw new BaseTransportError("listener_failed");
    }
    return this.listeningPort;
  }

  async start(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((raw) => {
      this.sockets.add(raw);
      raw.on("close", () => this.sockets.delete(raw));
      this.handleRaw(raw);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", () =>
        reject(new BaseTransportError("listener_failed")),
      );
      server.listen(this.options.port, this.options.host, () => resolve());
    }).catch((error) => {
      this.server = undefined;
      throw error;
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new BaseTransportError("listener_failed");
    }
    this.listeningPort = address.port;
    return address.port;
  }

  private handleRaw(raw: Socket): void {
    raw.setNoDelay(true);
    const timer = setTimeout(() => raw.destroy(), DEFAULT_HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    readLine(raw, PREAMBLE_MAX_BYTES).then(
      (line) => {
        clearTimeout(timer);
        if (line === PREAMBLE_CERT) {
          raw.end(this.options.hostCertificate.certPem);
          return;
        }
        if (line === PREAMBLE_PAIR) {
          raw.write(`${PREAMBLE_OK}\n`);
          raw.removeAllListeners("data");
          this.wrap(raw, false);
          return;
        }
        if (line === PREAMBLE_SESSION) {
          raw.write(`${PREAMBLE_OK}\n`);
          raw.removeAllListeners("data");
          this.wrap(raw, true);
          return;
        }
        this.options.onReject?.("bad_preamble");
        raw.destroy();
      },
      () => {
        clearTimeout(timer);
        raw.destroy();
      },
    );
  }

  private wrap(raw: Socket, session: boolean): void {
    let tlsSock: TLSSocket;
    try {
      const wrapOptions: Record<string, unknown> = {
        isServer: true,
        secureContext: session ? this.sessionContext : this.pairContext,
        ...(session
          ? {
              requestCert: true,
              rejectUnauthorized: true,
              ca: [this.options.hostCertificate.certPem],
            }
          : {}),
      };
      const TlsSocketCtor = TLSSocket as unknown as new (
        socket: Socket,
        options: Record<string, unknown>,
      ) => TLSSocket;
      tlsSock = new TlsSocketCtor(raw, wrapOptions);
    } catch {
      this.options.onReject?.("tls_error");
      raw.destroy();
      return;
    }
    this.sockets.add(tlsSock);
    tlsSock.on("close", () => this.sockets.delete(tlsSock));
    tlsSock.on("error", () => {
      this.options.onReject?.("tls_error");
      tlsSock.destroy();
    });
    tlsSock.once("secure", () => {
      const protocol = tlsSock.getProtocol?.() ?? "";
      if (protocol !== TLS_VERSION) {
        tlsSock.destroy();
        return;
      }
      if (!session) {
        this.options.onPairConnection(tlsSock);
        return;
      }
      const info = this.peerInfo(tlsSock);
      if (!info) {
        this.options.onReject?.("client_cert");
        tlsSock.destroy();
        return;
      }
      const authorized = (tlsSock as TLSSocket & { authorized?: boolean })
        .authorized;
      if (authorized !== true) {
        this.options.onReject?.("client_cert");
        tlsSock.destroy();
        return;
      }
      if (this.options.authorizeClient && !this.options.authorizeClient(info)) {
        this.options.onReject?.("client_cert");
        tlsSock.destroy();
        return;
      }
      this.options.onSessionConnection(tlsSock, info);
    });
  }

  private peerInfo(tlsSock: TLSSocket): ClientCertInfo | null {
    let peer: Record<string, unknown> | null = null;
    try {
      peer = tlsSock.getPeerCertificate(true) as unknown as Record<
        string,
        unknown
      > | null;
    } catch {
      return null;
    }
    if (!peer || typeof peer !== "object") return null;
    const subject = peer.subject as Record<string, string> | undefined;
    const commonName = subject?.CN;
    if (typeof commonName !== "string" || commonName.length === 0) return null;
    const raw = peer.raw as Buffer | undefined;
    const serialNumber =
      typeof peer.serialNumber === "string" ? peer.serialNumber : "";
    const validTo = typeof peer.valid_to === "string" ? peer.valid_to : "";
    if (!raw || !Buffer.isBuffer(raw)) return null;
    let cert: X509Certificate;
    try {
      cert = new X509Certificate(raw);
    } catch {
      return null;
    }
    if (Date.parse(cert.validTo) <= Date.now()) return null;
    const fingerprint = createHash("sha256").update(cert.raw).digest("hex");
    return {
      subject: commonName,
      commonName,
      serialNumber,
      validTo,
      fingerprint,
      rawDer: Buffer.from(cert.raw),
    };
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      try {
        sock.destroy();
      } catch {
        // The socket is already closed.
      }
    }
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    this.listeningPort = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

// ---------------------------------------------------------------------------
// Test helper: a tiny echo TLS 1.3 server without client certificates
// ---------------------------------------------------------------------------

/** Start a tiny TLS server for transport tests. Port 0 picks a free port. */
export async function startTestTlsServer(options: {
  certPem: string;
  keyPem: string;
  tls12Only?: boolean;
  requestCert?: boolean;
  ca?: string[];
  onConnection?: (socket: TLSSocket) => void;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const tlsServer = tlsCreateServer(
    {
      key: options.keyPem,
      cert: options.certPem,
      minVersion: options.tls12Only ? "TLSv1.2" : TLS_VERSION,
      maxVersion: options.tls12Only ? "TLSv1.2" : TLS_VERSION,
      ...(options.requestCert
        ? {
            requestCert: true,
            rejectUnauthorized: true,
            ...(options.ca ? { ca: options.ca } : {}),
          }
        : {}),
    },
    (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      options.onConnection?.(socket);
    },
  );
  await new Promise<void>((resolve, reject) => {
    tlsServer.once("error", reject);
    tlsServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = tlsServer.address();
  if (!address || typeof address === "string") {
    throw new Error("test server failed");
  }
  return {
    port: address.port,
    close: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    },
  };
}
