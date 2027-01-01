import { describe, expect, test } from "bun:test";
import { createDecipheriv, createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDesktopIdentity, generateHostIdentity } from "./pairing";
import {
  createRelayTicket,
  RELAY_BUCKETS,
  RELAY_HELLO_BYTES,
  RelayError,
  type RelayErrorCode,
  RelayPeer,
  RelayServer,
  RelayTicketIssuer,
  relayTicketTranscript,
  verifyRelayTicket,
} from "./relay";

const BASE_ID = "base-e2e-0001";
const MARKER =
  "SECRET_PATH_/home/alice/private/notes.txt SECRET_COMMAND_echo TOPSECRET_TOKEN_123";

function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("waitFor timeout"));
      }
    }, 10);
  });
}

function hasText(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle, "utf8"));
}

async function expectRelayError(
  promise: Promise<unknown>,
  code: RelayErrorCode,
): Promise<RelayError> {
  try {
    await promise;
    throw new Error("expected relay error");
  } catch (error) {
    if (!(error instanceof RelayError)) throw error;
    expect(error.code).toBe(code);
    return error;
  }
}

describe("relay tickets", () => {
  test("valid tickets verify; forged, tampered, expired and not-allowed keys are refused", () => {
    const host = generateHostIdentity();
    const other = generateHostIdentity();
    const allowed = new Set([host.publicKey]);
    const ticket = createRelayTicket(host, {
      baseId: BASE_ID,
      ttlMs: 60_000,
      nowMs: 1_000_000,
    });
    expect(ticket.v).toBe(1);
    expect(ticket.base_id).toBe(BASE_ID);
    expect(ticket.channel_id).toMatch(/^[0-9a-f]{32}$/);
    expect(ticket.exp).toBe(1_060_000);
    expect(ticket.host_public_key).toBe(host.publicKey);
    expect(relayTicketTranscript(ticket)).toContain("mars-relay-ticket-v1");
    expect(
      verifyRelayTicket(ticket, {
        nowMs: 1_000_001,
        allowedHostPublicKeys: allowed,
      }),
    ).toEqual({ ok: true, ticket });

    expect(
      verifyRelayTicket(ticket, {
        nowMs: 1_060_000,
        allowedHostPublicKeys: allowed,
      }),
    ).toEqual({ ok: false, error: "ticket_expired" });
    expect(
      verifyRelayTicket(
        { ...ticket, base_id: "base-other-0002" },
        { nowMs: 1_000_001, allowedHostPublicKeys: allowed },
      ),
    ).toEqual({ ok: false, error: "invalid_ticket" });
    expect(
      verifyRelayTicket(
        { ...ticket, channel_id: "0".repeat(32) },
        { nowMs: 1_000_001, allowedHostPublicKeys: allowed },
      ),
    ).toEqual({ ok: false, error: "invalid_ticket" });
    const forgedSignature = `${ticket.signature.slice(0, -2)}AA`;
    expect(
      verifyRelayTicket(
        { ...ticket, signature: forgedSignature },
        { nowMs: 1_000_001, allowedHostPublicKeys: allowed },
      ),
    ).toEqual({ ok: false, error: "invalid_ticket" });
    expect(
      verifyRelayTicket(ticket, {
        nowMs: 1_000_001,
        allowedHostPublicKeys: new Set([other.publicKey]),
      }),
    ).toEqual({ ok: false, error: "host_not_allowed" });

    const wrongKeyTicket = createRelayTicket(other, {
      baseId: BASE_ID,
      ttlMs: 60_000,
      nowMs: 1_000_000,
    });
    expect(
      verifyRelayTicket(wrongKeyTicket, {
        nowMs: 1_000_001,
        allowedHostPublicKeys: allowed,
      }),
    ).toEqual({ ok: false, error: "host_not_allowed" });

    expect(
      verifyRelayTicket({ v: 2 }, { nowMs: 1, allowedHostPublicKeys: allowed }),
    ).toEqual({ ok: false, error: "invalid_ticket" });
    expect(
      verifyRelayTicket(
        { ...ticket, exp: ticket.exp + 0.5 },
        { nowMs: 1_000_001, allowedHostPublicKeys: allowed },
      ),
    ).toEqual({ ok: false, error: "invalid_ticket" });
  });

  test("ticket issuer refuses revoked Bases", () => {
    const host = generateHostIdentity();
    const issuer = new RelayTicketIssuer(
      { publicKey: host.publicKey, privateKey: host.privateKey },
      () => 1_000_000,
    );
    const ticket = issuer.issue({ baseId: BASE_ID });
    expect(ticket.base_id).toBe(BASE_ID);
    expect(issuer.isRevoked(BASE_ID)).toBe(false);
    issuer.revoke(BASE_ID);
    expect(issuer.isRevoked(BASE_ID)).toBe(true);
    let caught: unknown;
    try {
      issuer.issue({ baseId: BASE_ID });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RelayError);
    expect((caught as RelayError).code).toBe("base_revoked");
  });
});

describe("relay server and end-to-end tunnel", () => {
  test("loopback relay forwards only ciphertext buckets and logs metadata only", async () => {
    const host = generateHostIdentity();
    const workerIdentity = generateDesktopIdentity();
    const forwarded: Uint8Array[] = [];
    const relay = await RelayServer.start({
      host: "127.0.0.1",
      port: 0,
      allowedHostPublicKeys: [host.publicKey],
      onForwardData: (payload) => {
        forwarded.push(Buffer.from(payload));
      },
    });
    const issuer = new RelayTicketIssuer(
      { publicKey: host.publicKey, privateKey: host.privateKey },
      () => 1_000_000,
    );
    const ticket = createRelayTicket(
      { publicKey: host.publicKey, privateKey: host.privateKey },
      { baseId: BASE_ID, nowMs: Date.now(), ttlMs: 60_000 },
    );
    const hostGot: Array<Record<string, unknown>> = [];
    const workerGot: Array<Record<string, unknown>> = [];
    const workerChunks: Array<{
      data: Uint8Array;
      final: boolean;
      offset: number;
    }> = [];
    let hostClosed = false;
    let workerClosed = false;
    try {
      const hostPeerPromise = RelayPeer.connect({
        role: "host",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: host.publicKey,
        identityPrivateKey: host.privateKey,
        expectedPeerPublicKey: workerIdentity.publicKey,
        expectedBaseId: BASE_ID,
        issuer,
        onControl: (frame) => {
          hostGot.push(frame as unknown as Record<string, unknown>);
        },
        onClose: () => {
          hostClosed = true;
        },
      });
      const workerPeerPromise = RelayPeer.connect({
        role: "worker",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: workerIdentity.publicKey,
        identityPrivateKey: workerIdentity.privateKey,
        expectedPeerPublicKey: host.publicKey,
        expectedBaseId: BASE_ID,
        onControl: (frame) => {
          workerGot.push(frame as unknown as Record<string, unknown>);
        },
        onChunk: (chunk) => {
          workerChunks.push(
            chunk as unknown as {
              data: Uint8Array;
              final: boolean;
              offset: number;
            },
          );
        },
        onClose: () => {
          workerClosed = true;
        },
      });
      const [hostPeer, workerPeer] = await Promise.all([
        hostPeerPromise,
        workerPeerPromise,
      ]);
      expect(hostPeer.sessionId).toMatch(/^[0-9a-f]{32}$/);
      expect(workerPeer.sessionId).toBe(hostPeer.sessionId);
      expect(hostPeer.channelId).toBe(ticket.channel_id);

      hostPeer.sendControl({ type: "error", code: "test", message: MARKER });
      await waitFor(() => workerGot.length === 1);
      expect(workerGot[0]?.type).toBe("error");
      expect(workerGot[0]?.message).toBe(MARKER);

      workerPeer.sendControl({ type: "heartbeat", ts: 123 });
      await waitFor(() => hostGot.length === 1);
      expect(hostGot[0]?.type).toBe("heartbeat");
      expect(hostGot[0]?.ts).toBe(123);

      const markerBytes = new TextEncoder().encode(
        "SECRET_FILE_BODY_CONTENT_XYZ",
      );
      const secretBody = Buffer.concat([
        Buffer.from(markerBytes),
        Buffer.alloc(256 * 1024 - markerBytes.length, 0x41),
      ]);
      hostPeer.sendChunk({
        reqId: "req-0001",
        offset: 0,
        data: secretBody,
        final: true,
      });
      await waitFor(() => workerChunks.length === 1);
      expect(Buffer.from(workerChunks[0]?.data ?? new Uint8Array())).toEqual(
        Buffer.from(secretBody),
      );
      expect(workerChunks[0]?.final).toBe(true);

      // The relay forwarded only fixed-size opaque buckets.
      expect(forwarded.length).toBeGreaterThanOrEqual(3);
      for (const payload of forwarded) {
        expect(RELAY_BUCKETS).toContain(
          payload.length as (typeof RELAY_BUCKETS)[number],
        );
        expect(hasText(payload, "SECRET_PATH")).toBe(false);
        expect(hasText(payload, "SECRET_COMMAND")).toBe(false);
        expect(hasText(payload, "SECRET_FILE_BODY")).toBe(false);
        expect(hasText(payload, host.privateKey)).toBe(false);
        expect(hasText(payload, workerIdentity.privateKey)).toBe(false);
      }
      // The raw E2E hello frames are fixed 1 KiB public-key frames only.
      const helloFrames = forwarded.filter(
        (payload) => payload.length === RELAY_HELLO_BYTES,
      );
      expect(helloFrames.length).toBeGreaterThanOrEqual(2);
      for (const payload of helloFrames) {
        expect(hasText(payload, "SECRET_")).toBe(false);
        expect(hasText(payload, host.privateKey)).toBe(false);
      }

      // An attacker with only relay metadata cannot decrypt a captured frame.
      const captured = forwarded[forwarded.length - 1] ?? new Uint8Array();
      expect(captured.length).toBeGreaterThan(RELAY_HELLO_BYTES);
      const wrongKey = createHash("sha256").update(ticket.channel_id).digest();
      const nonce = Buffer.from(captured).subarray(0, 12);
      const tag = Buffer.from(captured).subarray(captured.length - 16);
      const body = Buffer.from(captured).subarray(12, captured.length - 16);
      expect(() => {
        const decipher = createDecipheriv("aes-256-gcm", wrongKey, nonce);
        decipher.setAuthTag(tag);
        Buffer.concat([decipher.update(body), decipher.final()]);
      }).toThrow();

      // Relay logs hold only coarse time, opaque channel id, role and bucket labels.
      const logs = relay.logs();
      expect(logs.length).toBeGreaterThan(0);
      const allowedLogKeys = [
        "at",
        "event",
        "channel_id",
        "role",
        "size_bucket",
      ];
      for (const entry of logs) {
        for (const key of Object.keys(entry))
          expect(allowedLogKeys).toContain(key);
      }
      const serializedLogs = JSON.stringify(logs);
      expect(serializedLogs).not.toContain("SECRET_PATH");
      expect(serializedLogs).not.toContain("SECRET_COMMAND");
      expect(serializedLogs).not.toContain("SECRET_FILE_BODY");
      expect(serializedLogs).not.toContain(BASE_ID);
      expect(serializedLogs).not.toContain(host.privateKey);
      expect(serializedLogs).not.toContain(workerIdentity.privateKey);
      expect(serializedLogs).not.toContain(host.publicKey);
      const dataLogs = logs.filter((entry) => entry.event === "data");
      expect(dataLogs.length).toBeGreaterThan(0);
      expect(dataLogs.some((entry) => entry.size_bucket === "1KiB")).toBe(true);
      expect(dataLogs.some((entry) => entry.size_bucket === "1MiB")).toBe(true);
      for (const entry of dataLogs) {
        expect(["1KiB", "16KiB", "256KiB", "1MiB"]).toContain(
          entry.size_bucket ?? "",
        );
        expect(entry.channel_id).toBe(ticket.channel_id);
      }
      // Coarse time buckets are multiples of 5 s.
      for (const entry of logs) {
        expect(Date.parse(entry.at) % 5_000).toBe(0);
      }

      workerPeer.close();
      hostPeer.close();
      await waitFor(() => workerClosed && hostClosed);
      expect(issuer.isRevoked(BASE_ID)).toBe(false);
    } finally {
      await relay.stop();
    }
  });

  test("relay refuses forged, expired and wrong-host tickets", async () => {
    const host = generateHostIdentity();
    const attacker = generateHostIdentity();
    const workerIdentity = generateDesktopIdentity();
    const relay = await RelayServer.start({
      host: "127.0.0.1",
      port: 0,
      allowedHostPublicKeys: [host.publicKey],
    });
    try {
      const baseOptions = {
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        identityPublicKey: attacker.publicKey,
        identityPrivateKey: attacker.privateKey,
        expectedPeerPublicKey: workerIdentity.publicKey,
      };
      // Signed by a key the relay does not allow.
      const attackerTicket = createRelayTicket(attacker, {
        baseId: BASE_ID,
        nowMs: Date.now(),
        ttlMs: 60_000,
      });
      await expectRelayError(
        RelayPeer.connect({
          ...baseOptions,
          role: "host",
          ticket: attackerTicket,
          expectedBaseId: BASE_ID,
        }),
        "host_not_allowed",
      );
      // Forged by altering a signed field.
      const validTicket = createRelayTicket(host, {
        baseId: BASE_ID,
        nowMs: Date.now(),
        ttlMs: 60_000,
      });
      const forged = { ...validTicket, base_id: "base-forged-0002" };
      await expectRelayError(
        RelayPeer.connect({
          ...baseOptions,
          role: "host",
          ticket: forged,
          expectedBaseId: "base-forged-0002",
        }),
        "invalid_ticket",
      );
      // Expired ticket (the relay checks against real time).
      const expired = createRelayTicket(host, {
        baseId: BASE_ID,
        nowMs: Date.now() - 120_000,
        ttlMs: 1_000,
      });
      await expectRelayError(
        RelayPeer.connect({
          ...baseOptions,
          role: "host",
          ticket: expired,
          expectedBaseId: BASE_ID,
        }),
        "ticket_expired",
      );
      // A worker only uses tickets signed by its stored host identity.
      await expectRelayError(
        RelayPeer.connect({
          role: "worker",
          relayHost: "127.0.0.1",
          relayPort: relay.port,
          relayCertPem: relay.certPem,
          ticket: validTicket,
          identityPublicKey: workerIdentity.publicKey,
          identityPrivateKey: workerIdentity.privateKey,
          expectedPeerPublicKey: attacker.publicKey,
          expectedBaseId: BASE_ID,
        }),
        "host_not_allowed",
      );
      expect(relay.logs().every((entry) => entry.event !== "paired")).toBe(
        true,
      );
    } finally {
      await relay.stop();
    }
  });

  test("a peer with the wrong endpoint identity is refused during the E2E hello", async () => {
    const host = generateHostIdentity();
    const attacker = generateHostIdentity();
    const workerIdentity = generateDesktopIdentity();
    const relay = await RelayServer.start({
      host: "127.0.0.1",
      port: 0,
      allowedHostPublicKeys: [host.publicKey],
    });
    try {
      const ticket = createRelayTicket(host, {
        baseId: BASE_ID,
        nowMs: Date.now(),
        ttlMs: 60_000,
      });
      const maliciousHost = RelayPeer.connect({
        role: "host",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: attacker.publicKey,
        identityPrivateKey: attacker.privateKey,
        expectedPeerPublicKey: workerIdentity.publicKey,
        expectedBaseId: BASE_ID,
        timeoutMs: 2_000,
      });
      const workerPeer = RelayPeer.connect({
        role: "worker",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: workerIdentity.publicKey,
        identityPrivateKey: workerIdentity.privateKey,
        expectedPeerPublicKey: host.publicKey,
        expectedBaseId: BASE_ID,
        timeoutMs: 2_000,
      });
      const results = await Promise.allSettled([maliciousHost, workerPeer]);
      expect(results[1]?.status).toBe("rejected");
      if (results[1]?.status === "rejected") {
        expect(results[1].reason).toBeInstanceOf(RelayError);
        expect((results[1].reason as RelayError).code).toBe("bad_hello");
      }
      expect(results[0]?.status).toBe("rejected");
    } finally {
      await relay.stop();
    }
  });

  test("revoke closes the live channel at once and blocks future tickets", async () => {
    const host = generateHostIdentity();
    const workerIdentity = generateDesktopIdentity();
    const relay = await RelayServer.start({
      host: "127.0.0.1",
      port: 0,
      allowedHostPublicKeys: [host.publicKey],
    });
    try {
      const issuer = new RelayTicketIssuer(
        { publicKey: host.publicKey, privateKey: host.privateKey },
        () => 1_000_000,
      );
      const ticket = createRelayTicket(
        { publicKey: host.publicKey, privateKey: host.privateKey },
        { baseId: BASE_ID, nowMs: Date.now(), ttlMs: 60_000 },
      );
      let hostClosed = false;
      let workerClosed = false;
      const hostErrors: string[] = [];
      const workerErrors: string[] = [];
      const hostPeerPromise = RelayPeer.connect({
        role: "host",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: host.publicKey,
        identityPrivateKey: host.privateKey,
        expectedPeerPublicKey: workerIdentity.publicKey,
        expectedBaseId: BASE_ID,
        issuer,
        onClose: () => {
          hostClosed = true;
        },
        onError: (error) => {
          hostErrors.push(error.code);
        },
      });
      const workerPeerPromise = RelayPeer.connect({
        role: "worker",
        relayHost: "127.0.0.1",
        relayPort: relay.port,
        relayCertPem: relay.certPem,
        ticket,
        identityPublicKey: workerIdentity.publicKey,
        identityPrivateKey: workerIdentity.privateKey,
        expectedPeerPublicKey: host.publicKey,
        expectedBaseId: BASE_ID,
        onClose: () => {
          workerClosed = true;
        },
        onError: (error) => {
          workerErrors.push(error.code);
        },
      });
      const [hostPeer] = await Promise.all([
        hostPeerPromise,
        workerPeerPromise,
      ]);
      hostPeer.revokeBase(BASE_ID);
      await waitFor(() => hostClosed && workerClosed);
      expect(issuer.isRevoked(BASE_ID)).toBe(true);
      expect(relay.isRevoked(BASE_ID)).toBe(true);
      expect(workerErrors).toContain("peer_closed");
      expect(() => issuer.issue({ baseId: BASE_ID })).toThrow(RelayError);

      const freshButRevoked = createRelayTicket(host, {
        baseId: BASE_ID,
        nowMs: Date.now(),
        ttlMs: 60_000,
      });
      await expectRelayError(
        RelayPeer.connect({
          role: "host",
          relayHost: "127.0.0.1",
          relayPort: relay.port,
          relayCertPem: relay.certPem,
          ticket: freshButRevoked,
          identityPublicKey: host.publicKey,
          identityPrivateKey: host.privateKey,
          expectedPeerPublicKey: workerIdentity.publicKey,
          expectedBaseId: BASE_ID,
        }),
        "base_revoked",
      );
      const logs = relay.logs();
      expect(logs.some((entry) => entry.event === "revoke")).toBe(true);
      expect(logs.some((entry) => entry.event === "close")).toBe(true);
      expect(JSON.stringify(logs)).not.toContain(BASE_ID);
    } finally {
      await relay.stop();
    }
  });

  test("relay state directory keeps its identity with 0700/0600 permissions across restarts", async () => {
    const host = generateHostIdentity();
    const stateDir = mkdtempSync(join(tmpdir(), "mars-relay-state-"));
    rmSync(stateDir, { recursive: true, force: true });
    let firstPin = "";
    try {
      const first = await RelayServer.start({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        allowedHostPublicKeys: [host.publicKey],
      });
      firstPin = first.pin;
      await first.stop();
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(stateDir, "relay-identity.json")).mode & 0o777).toBe(
        0o600,
      );
      const second = await RelayServer.start({
        host: "127.0.0.1",
        port: 0,
        stateDir,
        allowedHostPublicKeys: [host.publicKey],
      });
      expect(second.pin).toBe(firstPin);
      await second.stop();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("relay refuses a server with no allowed host keys", async () => {
    let caught: unknown;
    try {
      await RelayServer.start({
        host: "127.0.0.1",
        port: 0,
        allowedHostPublicKeys: [],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RelayError);
    expect((caught as RelayError).code).toBe("invalid_config");
  });
});
