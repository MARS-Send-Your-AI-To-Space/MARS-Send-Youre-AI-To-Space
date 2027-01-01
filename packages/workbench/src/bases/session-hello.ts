/**
 * Signed session hello exchange shared by direct mutual-TLS reconnects and
 * relay end-to-end sessions.
 *
 * Both sides contribute a fresh X25519 ephemeral key and a random nonce; each
 * signs the transcript with its long-lived Ed25519 identity key. The session
 * key is HKDF-SHA256 over the X25519 shared secret, bound to the fresh session
 * id and Base id (same derivation as pairing.ts). An attacker or relay cannot
 * derive the session key or impersonate either side.
 */
import { randomBytes } from "node:crypto";
import {
  deriveSessionKey,
  signWithIdentity,
  verifyWithIdentity,
  x25519SharedSecret,
} from "./pairing";

export const HELLO_PROTOCOL_TAG = "mars-base-hello-v1";

export interface HelloTranscriptInput {
  role: "host" | "worker";
  base_id: string;
  session_id: string;
  agreement_public_key: string;
  nonce: string;
}

export function helloTranscript(input: HelloTranscriptInput): string {
  return JSON.stringify([
    1,
    HELLO_PROTOCOL_TAG,
    input.role,
    input.base_id,
    input.session_id,
    input.agreement_public_key,
    input.nonce,
  ]);
}

export interface HelloFields {
  role: "host" | "worker";
  base_id: string;
  session_id: string;
  agreement_public_key: string;
  nonce: string;
  signature: string;
}

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

/** True when the value is an X25519 SPKI public key in base64url form. */
export function isX25519PublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{59}$/.test(value))
    return false;
  try {
    const der = Buffer.from(value, "base64url");
    return der.length === 44 && der.subarray(0, 12).equals(X25519_SPKI_PREFIX);
  } catch {
    return false;
  }
}

/** Make a signed hello for one session. The ephemeral private key stays local. */
export function createHello(input: {
  role: "host" | "worker";
  baseId: string;
  sessionId: string;
  identityPrivateKey: string;
  agreementPublicKey: string;
  nonce?: string;
}): HelloFields {
  const nonce = input.nonce ?? randomBytes(16).toString("base64url");
  const signature = signWithIdentity(
    input.identityPrivateKey,
    helloTranscript({
      role: input.role,
      base_id: input.baseId,
      session_id: input.sessionId,
      agreement_public_key: input.agreementPublicKey,
      nonce,
    }),
  );
  return {
    role: input.role,
    base_id: input.baseId,
    session_id: input.sessionId,
    agreement_public_key: input.agreementPublicKey,
    nonce,
    signature,
  };
}

/** Verify a peer hello against its known identity key and expected ids. */
export function verifyHello(input: {
  frame: Record<string, unknown>;
  role: "host" | "worker";
  expectedBaseId: string;
  expectedSessionId?: string;
  expectedIdentityPublicKey: string;
}): boolean {
  const frame = input.frame;
  if (frame.role !== input.role) return false;
  if (frame.base_id !== input.expectedBaseId) return false;
  if (
    typeof frame.session_id !== "string" ||
    !/^[A-Za-z0-9_.:-]{8,128}$/.test(frame.session_id)
  ) {
    return false;
  }
  if (
    input.expectedSessionId !== undefined &&
    frame.session_id !== input.expectedSessionId
  ) {
    return false;
  }
  if (!isX25519PublicKey(frame.agreement_public_key)) return false;
  if (
    typeof frame.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(frame.nonce)
  )
    return false;
  if (typeof frame.signature !== "string") return false;
  return verifyWithIdentity(
    input.expectedIdentityPublicKey,
    helloTranscript({
      role: input.role,
      base_id: input.expectedBaseId,
      session_id: frame.session_id,
      agreement_public_key: frame.agreement_public_key,
      nonce: frame.nonce,
    }),
    frame.signature,
  );
}

/** Derive the 32-byte session key (base64url) from both ephemeral keys. */
export function deriveHelloSessionKey(input: {
  localAgreementPrivateKey: string;
  peerAgreementPublicKey: string;
  sessionId: string;
  baseId: string;
}): string {
  const shared = x25519SharedSecret(
    input.localAgreementPrivateKey,
    input.peerAgreementPublicKey,
  );
  return deriveSessionKey({
    sharedSecret: shared,
    sessionId: input.sessionId,
    baseId: input.baseId,
  });
}
