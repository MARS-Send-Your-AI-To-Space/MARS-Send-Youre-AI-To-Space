import { describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer, connect as netConnect } from "node:net";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { FrameChannel } from "./framing";
import { generateHostIdentity, hostPin } from "./pairing";
import {
  BaseTransportError,
  type ClientCertInfo,
  certificateFingerprint,
  certificatePinFromPem,
  certificatePublicKey,
  connectMutualTls,
  connectPinnedTls,
  createClientCertificate,
  createHostCertificate,
  createSelfSignedCertificate,
  fetchHostCertificate,
  HostTlsListener,
  PREAMBLE_PAIR,
  startTestTlsServer,
  TLS_VERSION,
  verifyCertificatePin,
} from "./transport";

function expectTransportError(
  error: unknown,
  code: BaseTransportError["code"],
) {
  expect(error).toBeInstanceOf(BaseTransportError);
  expect((error as BaseTransportError).code).toBe(code);
  return error as BaseTransportError;
}

async function listen(
  options: {
    identity?: ReturnType<typeof generateHostIdentity>;
    authorizeClient?: (info: ClientCertInfo) => boolean;
    onPair?: (socket: TLSSocket) => void;
    onSession?: (socket: TLSSocket, info: ClientCertInfo) => void;
  } = {},
) {
  const identity = options.identity ?? generateHostIdentity();
  const hostCertificate = createHostCertificate(identity);
  const pairSockets: TLSSocket[] = [];
  const sessionSockets: TLSSocket[] = [];
  const sessionInfos: ClientCertInfo[] = [];
  const rejects: string[] = [];
  const listener = new HostTlsListener({
    host: "127.0.0.1",
    port: 0,
    identity,
    hostCertificate,
    ...(options.authorizeClient
      ? { authorizeClient: options.authorizeClient }
      : {}),
    onPairConnection: (socket) => {
      pairSockets.push(socket);
      options.onPair?.(socket);
    },
    onSessionConnection: (socket, info) => {
      sessionSockets.push(socket);
      sessionInfos.push(info);
      options.onSession?.(socket, info);
    },
    onReject: (reason) => rejects.push(reason),
  });
  const port = await listener.start();
  return {
    identity,
    hostCertificate,
    listener,
    port,
    pairSockets,
    sessionSockets,
    sessionInfos,
    rejects,
  };
}

describe("TLS certificates", () => {
  test("the host certificate is a standard X.509 cert with the Ed25519 identity key in SPKI", () => {
    const identity = generateHostIdentity();
    const cert = createHostCertificate(identity);
    const parsed = new X509Certificate(cert.certPem);
    expect(parsed.subject).toBe("CN=mars-base-host");
    expect(parsed.issuer).toBe("CN=mars-base-host");
    expect(parsed.ca).toBe(true);
    expect(parsed.publicKey.asymmetricKeyType).toBe("ed25519");
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(certificatePublicKey(cert.certPem)).toBe(identity.publicKey);
    expect(certificatePinFromPem(cert.certPem)).toBe(identity.pin);
    expect(certificatePinFromPem(cert.certPem)).toBe(
      hostPin(identity.publicKey),
    );
    expect(verifyCertificatePin(cert.certPem, identity.pin)).toBe(true);
    expect(
      verifyCertificatePin(
        cert.certPem,
        "0000-0000-0000-0000-0000-0000-0000-0000",
      ),
    ).toBe(false);
    expect(certificateFingerprint(cert.certPem)).toHaveLength(64);
  });

  test("client certificates are signed by the host identity and carry the Base id", () => {
    const identity = generateHostIdentity();
    const host = createHostCertificate(identity);
    const client = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: host.keyPem,
      baseId: "base-1234abcd",
    });
    const hostX509 = new X509Certificate(host.certPem);
    const parsed = new X509Certificate(client.certPem);
    expect(parsed.subject).toBe("CN=mars-base-client:base-1234abcd");
    expect(parsed.issuer).toBe("CN=mars-base-host");
    expect(parsed.ca).toBe(false);
    expect(parsed.verify(hostX509.publicKey)).toBe(true);
    expect(client.keyPem).toContain("BEGIN PRIVATE KEY");
    expect(client.serial.length).toBeGreaterThan(10);
    expect(certificatePublicKey(client.certPem)).not.toBe(identity.publicKey);
    expect(parsed.validTo.length).toBeGreaterThan(4);
  });
});

describe("pinned TLS 1.3 pairing connection", () => {
  test("a wrong pin sends nothing secret and reports the fixed message", async () => {
    const env = await listen();
    const wrongPin = env.identity.pin.replace(/.$/, (c) =>
      c === "0" ? "1" : "0",
    );
    let caught: unknown;
    try {
      await connectPinnedTls({
        host: "127.0.0.1",
        port: env.port,
        pin: wrongPin,
      });
    } catch (error) {
      caught = error;
    }
    const error = expectTransportError(caught, "host_pin_mismatch");
    expect(error.message).toBe(
      "Host key does not match the pin. Nothing was shared.",
    );
    expect(env.pairSockets).toHaveLength(0);
    expect(env.sessionSockets).toHaveLength(0);
    // The certificate itself is public and matches its pin.
    const pem = await fetchHostCertificate({
      host: "127.0.0.1",
      port: env.port,
    });
    expect(verifyCertificatePin(pem, env.identity.pin)).toBe(true);
    await env.listener.stop();
  });

  test("a valid pin connects with TLS 1.3 and rejects plaintext or TLS 1.2", async () => {
    const env = await listen();
    const conn = await connectPinnedTls({
      host: "127.0.0.1",
      port: env.port,
      pin: env.identity.pin,
    });
    expect(conn.protocol).toBe(TLS_VERSION);
    expect(conn.hostPublicKey).toBe(env.identity.publicKey);
    expect(conn.pin).toBe(env.identity.pin);
    const hostSide = new Promise<TLSSocket>((resolve) => {
      const check = () => {
        if (env.pairSockets[0]) resolve(env.pairSockets[0]);
        else setTimeout(check, 5);
      };
      check();
    });
    const serverSocket = await hostSide;
    const received = new Promise<string>((resolve) => {
      const channel = new FrameChannel({
        stream: serverSocket,
        role: "host",
        onControl: (frame) => resolve(String(frame.type)),
      });
      void channel;
    });
    const clientChannel = new FrameChannel({
      stream: conn.socket,
      role: "worker",
    });
    clientChannel.sendControl({
      type: "hello",
      role: "worker",
      proto_version: 1,
    });
    expect(await received).toBe("hello");
    clientChannel.destroy();
    await env.listener.stop();

    // Plain TCP server: the certificate fetch fails closed.
    const plainSockets = new Set<import("node:net").Socket>();
    const plain = createServer((socket) => {
      plainSockets.add(socket);
      socket.end();
    });
    await new Promise<void>((resolve) =>
      plain.listen(0, "127.0.0.1", () => resolve()),
    );
    const plainPort = (plain.address() as AddressInfo).port;
    let plainError: unknown;
    try {
      await connectPinnedTls({
        host: "127.0.0.1",
        port: plainPort,
        pin: env.identity.pin,
      });
    } catch (error) {
      plainError = error;
    }
    expectTransportError(plainError, "certificate_invalid");
    for (const socket of plainSockets) socket.destroy();
    await new Promise<void>((resolve) => plain.close(() => resolve()));

    // TLS 1.2-only server is refused by the TLS 1.3 client.
    const tls12 = await startTestTlsServer({
      certPem: env.hostCertificate.certPem,
      keyPem: env.hostCertificate.keyPem,
      tls12Only: true,
    });
    let versionError: unknown;
    const raw = netConnect({ host: "127.0.0.1", port: tls12.port });
    await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
    try {
      const socket = tlsConnect({
        socket: raw,
        ca: [env.hostCertificate.certPem],
        rejectUnauthorized: true,
        minVersion: TLS_VERSION,
        maxVersion: TLS_VERSION,
        servername: "mars-base-host",
        checkServerIdentity: () => undefined,
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", () => resolve());
        socket.once("error", (error) => reject(error));
        socket.once("close", () => reject(new Error("closed")));
      });
    } catch (error) {
      versionError = error;
    }
    expect(versionError).toBeInstanceOf(Error);
    raw.destroy();
    await tls12.close();
  });

  test("the host listener refuses TLS 1.2 and plaintext garbage", async () => {
    const env = await listen();
    const raw = netConnect({ host: "127.0.0.1", port: env.port });
    await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
    raw.write("MARS-PAIR\n");
    await new Promise<void>((resolve) => raw.once("data", () => resolve()));
    raw.removeAllListeners("data");
    let error: unknown;
    const socket = tlsConnect({
      socket: raw,
      ca: [env.hostCertificate.certPem],
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      servername: "mars-base-host",
      checkServerIdentity: () => undefined,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("secureConnect", () => resolve());
        socket.once("error", (err) => reject(err));
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    raw.destroy();

    const garbage = netConnect({ host: "127.0.0.1", port: env.port });
    await new Promise<void>((resolve) =>
      garbage.once("connect", () => resolve()),
    );
    garbage.write("GET / HTTP/1.1\r\n\r\n");
    await new Promise<void>((resolve) =>
      garbage.once("close", () => resolve()),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(env.rejects).toContain("bad_preamble");
    expect(env.pairSockets).toHaveLength(0);
    await env.listener.stop();
  });
});

describe("mutual TLS session connection", () => {
  test("a valid client certificate connects; unknown, expired and revoked certificates are refused", async () => {
    const env = await listen({
      authorizeClient: (info) =>
        info.commonName === "mars-base-client:base-active",
    });
    const identity = env.identity;
    const hostCert = env.hostCertificate;
    const active = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: hostCert.keyPem,
      baseId: "base-active",
    });
    const revoked = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: hostCert.keyPem,
      baseId: "base-revoked",
    });
    const expired = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: hostCert.keyPem,
      baseId: "base-expired",
      now: Date.now() - 10 * 24 * 60 * 60 * 1000,
      ttlMs: 1000,
    });
    const otherIdentity = generateHostIdentity();
    const otherHost = createHostCertificate(otherIdentity);
    const unknown = createClientCertificate({
      hostIdentity: otherIdentity,
      hostKeyPem: otherHost.keyPem,
      baseId: "base-unknown",
    });
    expect(expired.expiresAt).toBeLessThan(Date.now());

    const conn = await connectMutualTls({
      host: "127.0.0.1",
      port: env.port,
      hostCertPem: hostCert.certPem,
      hostPublicKey: identity.publicKey,
      clientCertPem: active.certPem,
      clientKeyPem: active.keyPem,
    });
    expect(conn.protocol).toBe(TLS_VERSION);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(env.sessionSockets).toHaveLength(1);
    expect(env.sessionInfos[0]!.commonName).toBe(
      "mars-base-client:base-active",
    );
    expect(env.sessionInfos[0]!.serialNumber.length).toBeGreaterThan(0);
    conn.socket.destroy();

    // A revoked Base, an unknown certificate and an expired certificate must
    // all fail closed: the handshake errors, or the host closes the socket
    // before the worker can use it.
    const expectRejected = async (cert: {
      certPem: string;
      keyPem: string;
    }) => {
      let rejected = false;
      try {
        const bad = await connectMutualTls({
          host: "127.0.0.1",
          port: env.port,
          hostCertPem: hostCert.certPem,
          hostPublicKey: identity.publicKey,
          clientCertPem: cert.certPem,
          clientKeyPem: cert.keyPem,
        });
        // The server may send its TLS alert or destroy the socket right after
        // our handshake completes; wait briefly and require the socket to close.
        rejected = await new Promise<boolean>((resolve) => {
          if (bad.socket.destroyed || bad.socket.closed) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => {
            bad.socket.destroy();
            resolve(false);
          }, 400);
          bad.socket.once("close", () => {
            clearTimeout(timer);
            resolve(true);
          });
          bad.socket.once("error", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
      } catch (err) {
        rejected = err instanceof BaseTransportError;
      }
      return rejected;
    };

    // Revoked Base: rejected by authorizeClient at the TLS handshake boundary.
    expect(await expectRejected(revoked)).toBe(true);
    // Unknown certificate from another host: chain verification rejects it.
    expect(await expectRejected(unknown)).toBe(true);
    // Expired certificate: rejected by TLS validity check.
    expect(await expectRejected(expired)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(env.sessionInfos.map((info) => info.commonName)).toEqual([
      "mars-base-client:base-active",
    ]);
    expect(env.rejects).toContain("client_cert");
    await env.listener.stop();
  });

  test("a changed host key fails with the distinct error before connecting", async () => {
    const identity = generateHostIdentity();
    const other = generateHostIdentity();
    const hostCert = createHostCertificate(identity);
    const client = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: hostCert.keyPem,
      baseId: "base-1234",
    });
    let caught: unknown;
    try {
      await connectMutualTls({
        host: "127.0.0.1",
        port: 1,
        hostCertPem: hostCert.certPem,
        hostPublicKey: other.publicKey,
        clientCertPem: client.certPem,
        clientKeyPem: client.keyPem,
      });
    } catch (error) {
      caught = error;
    }
    const error = expectTransportError(caught, "host_key_changed");
    expect(error.message).toBe("Host key changed. Pair this Base again.");
  });

  test("server key and client key material never appear in errors or error text", async () => {
    const identity = generateHostIdentity();
    const hostCert = createHostCertificate(identity);
    const client = createClientCertificate({
      hostIdentity: identity,
      hostKeyPem: hostCert.keyPem,
      baseId: "base-secret",
    });
    const errors: string[] = [];
    for (const fn of [
      () => connectPinnedTls({ host: "127.0.0.1", port: 1, pin: identity.pin }),
      () => connectPinnedTls({ host: "127.0.0.1", port: 1, pin: "not-a-pin" }),
      () =>
        connectMutualTls({
          host: "127.0.0.1",
          port: 1,
          hostCertPem: hostCert.certPem,
          hostPublicKey: identity.publicKey,
          clientCertPem: client.certPem,
          clientKeyPem: client.keyPem,
        }),
    ]) {
      try {
        await fn();
      } catch (error) {
        errors.push(`${(error as Error).name}: ${(error as Error).message}`);
      }
    }
    const text = errors.join("\n");
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(text).not.toContain(identity.privateKey);
    expect(text).not.toContain(identity.agreementPrivateKey);
    expect(text).not.toContain("BEGIN PRIVATE KEY");
    expect(text).not.toContain(client.keyPem.slice(30, 80));
    expect(text).not.toContain(hostCert.keyPem.slice(30, 80));
  });
});

void createSelfSignedCertificate;
void PREAMBLE_PAIR;
