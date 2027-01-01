/**
 * Host Bases service (B1/B2): startable TLS 1.3 listener, pairing flow, mTLS
 * sessions, sealed frames, file operations, Execute approvals and limits,
 * revoke / stop-everything, and secure local state.
 *
 * Secrets (join keys, private keys, session keys, tokens, env values) are kept
 * out of logs, audit records and error text. Join keys exist in memory only
 * (hash) and leave this module once, to the caller that prints the join line.
 */
import {
  createHash,
  createPrivateKey,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import type { TLSSocket } from "node:tls";
import {
  type ApprovalCard,
  type BaseSessionState,
  buildApprovalCard,
  createBaseSession,
  disconnect,
  EXEC_ERRORS,
  type ExecRequest,
  execArgv,
  hashExecRequest,
  heartbeat,
  isStale,
  LOCAL_USER,
  setLocalConsent,
  stopEverything,
  validateExecRequest,
} from "./execute";
import {
  ChunkReceiver,
  type ControlFrame,
  FrameChannel,
  InFlightTracker,
  MAX_CHUNK_BYTES,
  MAX_FILE_TRANSFER_BYTES,
  type ReceivedChunk,
  sha256Hex,
  splitFileChunks,
  TransferBudget,
} from "./framing";
import {
  acceptPairRequest,
  buildJoinCommand,
  generateAgreementKeyPair,
  generateHostIdentity,
  grantFolder,
  JoinKeyStore,
  PROTO_VERSION,
  setPolicy as setRecordPolicy,
  verifyHostPin,
} from "./pairing";
import {
  createHello,
  deriveHelloSessionKey,
  verifyHello,
} from "./session-hello";
import {
  appendAuditJsonl,
  ensureSecureDirectory,
  type HostAuditRecord,
  readAuditJsonl,
  readSecureFileIfExists,
  readSecureJsonIfExists,
  StateStoreError,
  safeAuditDetail,
  secureJoin,
  writeSecureFile,
  writeSecureJson,
} from "./state-store";
import {
  type ClientCertInfo,
  certificateFingerprint,
  createClientCertificate,
  createHostCertificate,
  type HostCertificate,
  HostTlsListener,
} from "./transport";
import {
  BASE_POLICY_LIST,
  type BasePolicy,
  type GrantedFolder,
  type PairedBaseRecord,
} from "./types";
import {
  type BaseDiffFile,
  type BaseListEntry,
  MAX_FILE_BYTES,
  WORKER_ERRORS,
  type WorkerErrorCode,
} from "./workspace";

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_MISSED_LIMIT = 3;
export const HOST_REQUEST_TIMEOUT_MS = 30_000;
export const PAIRING_TIMEOUT_MS = 60_000;
export const MAX_HOST_AUDIT_MEMORY = 1_000;
export const HOST_CLIENT_CERT_PREFIX = "mars-base-client:";

export interface HostServiceOptions {
  stateDir: string;
  host?: string;
  port?: number;
  /** Host name or address put in join lines. Required for 0.0.0.0 / :: binds. */
  advertiseHost?: string;
  /** Policy sent at the end of pairing. Default `read_write`. */
  defaultPolicy?: BasePolicy;
  now?: () => number;
  /** Both sides confirm the safety phrase; this is the host-side prompt. */
  confirmSafetyPhrase?: (
    phrase: string,
    baseName: string,
  ) => boolean | Promise<boolean>;
  onEvent?: (event: HostServiceEvent) => void;
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
}

export type HostServiceEvent =
  | { type: "safety_phrase"; baseName: string; phrase: string }
  | {
      type: "paired";
      baseId: string;
      name: string;
      policy: BasePolicy;
      folders: GrantedFolder[];
    }
  | { type: "pairing_denied"; code: string; message: string }
  | {
      type: "base";
      baseId: string;
      name: string;
      online: boolean;
      sessionId: string | null;
    }
  | { type: "revoked"; baseId: string; name: string }
  | { type: "stopped"; baseId: string }
  | { type: "audit"; record: HostAuditRecord };

export interface HostJoin {
  joinLine: string;
  key: string;
  expires_at: number;
  pin: string;
}

export interface HostGrantInfo {
  grantId: string;
  path: string;
  mode: "ro" | "rw";
}

export interface HostBaseStatus {
  base_id: string;
  name: string;
  online: boolean;
  connected: boolean;
  session_id: string | null;
  policy: BasePolicy;
  folders: GrantedFolder[];
  paired_at: string;
  last_seen: string;
  revoked_at: string | null;
  grants: HostGrantInfo[];
}

export interface HostExecInput {
  argv: string[];
  cwd: string;
  grantId?: string;
  envDiff?: Record<string, string>;
  timeoutSecs?: number;
  outputCap?: number;
  purpose?: string;
  /** Ask the person at the Base to confirm in the worker terminal. */
  askLocal?: boolean;
}

export interface HostExecOptions {
  /** Host-side approval for the exact command. No callback means deny. */
  approve?: (
    card: ApprovalCard,
    request: { request_id: string; request_hash: string },
  ) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

export type HostExecResult =
  | {
      ok: true;
      req_id: string;
      exit_code: number;
      stdout: string;
      stderr: string;
      timed_out: boolean;
      cancelled: boolean;
      truncated: boolean;
      duration_ms: number;
    }
  | { ok: false; req_id: string | null; error: string; denied?: boolean };

export interface HostWriteOptions {
  mode?: "create" | "replace" | "patch";
  expectedSha256?: string;
}

interface HostCredential {
  serial: string;
  fingerprint: string;
  expiresAt: number;
}

interface HostGrant {
  grant_id: string;
  path: string;
  mode: "ro" | "rw";
}

interface StoredBases {
  version: 1;
  records: PairedBaseRecord[];
}

interface StoredCredentials {
  version: 1;
  credentials: Record<string, HostCredential>;
}

interface StoredGrants {
  version: 1;
  grants: Record<string, HostGrant[]>;
}

interface PendingFs {
  reqId: string;
  kind: "control" | "read";
  resolve: (frame: ControlFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  receiver?: ChunkReceiver;
  expectedSha?: string;
}

interface PendingExec {
  reqId: string;
  request: ExecRequest;
  requestHash: string;
  stage: "await_pending" | "await_output";
  resolve: (result: HostExecResult) => void;
  stdout: string;
  stderr: string;
  timer: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
  outputCap: number;
  hostOptions?: HostExecOptions;
  recordName?: string;
  askLocal?: boolean;
}

interface HostConnection {
  baseId: string;
  sessionId: string;
  socket: TLSSocket;
  channel: FrameChannel;
  state: BaseSessionState;
  established: boolean;
  ephemeralPrivateKey: string | null;
  lastInboundAt: number;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  staleTimer?: ReturnType<typeof setInterval>;
  pendingFs: Map<string, PendingFs>;
  pendingExec: Map<string, PendingExec>;
  pendingPolicyAck?:
    | {
        policy: BasePolicy;
        resolve: (result: { ok: boolean; error?: string }) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  closed: boolean;
  budget: TransferBudget;
  inFlight: InFlightTracker;
}

interface PairingContext {
  record: PairedBaseRecord;
  sessionId: string;
  credential: HostCredential;
  cwd: string;
  phrase: string;
  baseName: string;
  hostConfirmed: boolean | null;
  workerConfirmed: boolean | null;
  folderReqId: string | null;
  grant: HostGrant | null;
  policy: BasePolicy;
}

const FIXED_DENIED = "The Base refused the request.";
const FIXED_INVALID = "The request is not valid.";

type OutControl = Parameters<FrameChannel["sendControl"]>[0];

function fixedFsError(code: unknown): string {
  if (typeof code === "string" && Object.hasOwn(WORKER_ERRORS, code)) {
    return WORKER_ERRORS[code as WorkerErrorCode];
  }
  return FIXED_DENIED;
}

function fixedExecDenied(reason: unknown): string {
  switch (reason) {
    case "policy":
      return EXEC_ERRORS.policy;
    case "consent":
      return EXEC_ERRORS.consent;
    case "local_denied":
      return "The local user denied the command.";
    case "approval_already_used":
      return EXEC_ERRORS.approvalAlreadyUsed;
    case "approval_expired":
      return EXEC_ERRORS.approvalExpired;
    case "approval_not_found":
      return EXEC_ERRORS.approvalNotFound;
    case "stopped":
      return EXEC_ERRORS.stopped;
    case "revoked":
      return EXEC_ERRORS.revoked;
    case "cancelled":
      return "The command was cancelled.";
    case "runner_failed":
      return EXEC_ERRORS.runnerFailed;
    case "host_denied":
      return "Approval was denied.";
    case "request_mismatch":
      return EXEC_ERRORS.approvalWrongCommand;
    default:
      return FIXED_DENIED;
  }
}

function pkcs8PemFromBase64Url(privateKey: string): string {
  const der = Buffer.from(privateKey, "base64url");
  const body =
    der
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

function normalizeSerial(serial: string): string {
  return serial.replace(/^0+/, "").toLowerCase();
}

function isAbsolutePathLike(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes("\0") &&
    (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value))
  );
}

function isSafeRelPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0"))
    return false;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/.test(value)
  )
    return false;
  const parts = value.split(/[\\/]/);
  return !parts.some((part) => part === "..");
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error &&
    error.message.length > 0 &&
    error.message.length <= 300
    ? error.message
    : fallback;
}

function recordFromJson(value: unknown): PairedBaseRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.base_id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.host_public_key !== "string" ||
    typeof raw.desktop_public_key !== "string" ||
    typeof raw.safety_phrase !== "string" ||
    typeof raw.policy !== "string" ||
    !(BASE_POLICY_LIST as readonly string[]).includes(raw.policy) ||
    !Array.isArray(raw.folders) ||
    typeof raw.paired_at !== "string" ||
    typeof raw.last_seen !== "string" ||
    (raw.revoked_at !== null && typeof raw.revoked_at !== "string") ||
    raw.version !== 1
  ) {
    return null;
  }
  const folders: GrantedFolder[] = [];
  for (const folder of raw.folders) {
    if (!folder || typeof folder !== "object" || Array.isArray(folder))
      return null;
    const f = folder as Record<string, unknown>;
    if (
      typeof f.path !== "string" ||
      (f.mode !== "ro" && f.mode !== "rw") ||
      typeof f.granted_at !== "string"
    ) {
      return null;
    }
    folders.push({ path: f.path, mode: f.mode, granted_at: f.granted_at });
  }
  return {
    base_id: raw.base_id,
    name: raw.name,
    host_public_key: raw.host_public_key,
    desktop_public_key: raw.desktop_public_key,
    safety_phrase: raw.safety_phrase,
    policy: raw.policy as BasePolicy,
    folders,
    paired_at: raw.paired_at,
    last_seen: raw.last_seen,
    revoked_at: raw.revoked_at as string | null,
    version: 1,
  };
}

/**
 * Startable host Base service. Handles the TLS listener, pairing, mTLS session
 * channels, file requests, Execute flow, revocation and local audit.
 */
export class HostBaseService {
  private readonly options: HostServiceOptions;
  private readonly now: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stateDir: string;
  private readonly auditPath: string;
  private readonly identityPath: string;
  private readonly certPath: string;
  private readonly basesPath: string;
  private readonly credentialsPath: string;
  private readonly grantsPath: string;
  private identity: {
    publicKey: string;
    privateKey: string;
    agreementPublicKey: string;
    agreementPrivateKey: string;
    pin: string;
  } | null = null;
  private hostCertificate: HostCertificate | null = null;
  private listener: HostTlsListener | null = null;
  private readonly joinKeys: JoinKeyStore;
  private readonly records = new Map<string, PairedBaseRecord>();
  private readonly credentials = new Map<string, HostCredential>();
  private readonly grants = new Map<string, Map<string, HostGrant>>();
  private readonly connections = new Map<string, HostConnection>();
  private readonly auditMemory: HostAuditRecord[] = [];
  private listeningPort: number | null = null;
  private started = false;

  constructor(options: HostServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS;
    this.stateDir = options.stateDir;
    this.auditPath = secureJoin(this.stateDir, "audit.jsonl");
    this.identityPath = secureJoin(this.stateDir, "host-identity.json");
    this.certPath = secureJoin(this.stateDir, "host-cert.pem");
    this.basesPath = secureJoin(this.stateDir, "bases.json");
    this.credentialsPath = secureJoin(this.stateDir, "credentials.json");
    this.grantsPath = secureJoin(this.stateDir, "grants.json");
    this.joinKeys = new JoinKeyStore(() => this.now());
  }

  get port(): number {
    if (this.listeningPort === null)
      throw new Error("The host service is not listening.");
    return this.listeningPort;
  }

  get hostPublicKey(): string {
    this.requireIdentity();
    return this.identity!.publicKey;
  }

  get pin(): string {
    this.requireIdentity();
    return this.identity!.pin;
  }

  private requireIdentity() {
    if (!this.identity) throw new Error("The host service is not started.");
    return this.identity;
  }

  private emit(event: HostServiceEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch {
      // UI callbacks must not break the service.
    }
  }

  private audit(
    baseId: string | null,
    action: string,
    requestHash: string | null,
    decision: "allowed" | "denied",
    detail: string,
    secrets: readonly string[] = [],
  ): HostAuditRecord {
    const record: HostAuditRecord = {
      at: new Date(this.now()).toISOString(),
      base_id: baseId,
      action: action.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 48),
      request_hash: requestHash,
      decision,
      detail: safeAuditDetail(detail, secrets),
    };
    this.auditMemory.push(record);
    while (this.auditMemory.length > MAX_HOST_AUDIT_MEMORY)
      this.auditMemory.shift();
    try {
      appendAuditJsonl(this.auditPath, record);
    } catch {
      // Audit storage failure never causes secrets to be logged elsewhere.
    }
    this.emit({ type: "audit", record });
    return record;
  }

  /** Load and validate host state (0700 dirs, 0600 files, no symlinks). */
  async start(): Promise<number> {
    if (this.started) return this.port;
    ensureSecureDirectory(this.stateDir);
    this.loadOrCreateIdentity();
    this.loadOrCreateCertificate();
    this.loadRecords();
    this.loadCredentials();
    this.loadGrants();
    const identity = this.requireIdentity();
    const hostCertificate = this.hostCertificate;
    if (!hostCertificate) throw new StateStoreError("invalid_state");
    const bindHost = this.options.host ?? "127.0.0.1";
    const bindPort = this.options.port ?? 7443;
    if (
      bindPort !== 0 &&
      (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535)
    ) {
      throw new Error("The port is not valid.");
    }
    if (
      (bindHost === "0.0.0.0" || bindHost === "::") &&
      !this.options.advertiseHost
    ) {
      throw new Error(
        "Give an address to put in the join line for a LAN bind.",
      );
    }
    const listener = new HostTlsListener({
      host: bindHost,
      port: bindPort,
      identity,
      hostCertificate,
      authorizeClient: (info) => this.authorizeClient(info),
      onPairConnection: (socket) => {
        this.handlePairConnection(socket);
      },
      onSessionConnection: (socket, info) => {
        this.handleSessionConnection(socket, info);
      },
      onReject: (reason) => {
        this.audit(null, "tls_reject", null, "denied", `refused: ${reason}`);
      },
    });
    this.listener = listener;
    this.listeningPort = await listener.start();
    this.started = true;
    return this.listeningPort;
  }

  async stop(): Promise<void> {
    this.started = false;
    const listener = this.listener;
    this.listener = null;
    if (listener) await listener.stop();
    for (const conn of [...this.connections.values()]) {
      this.closeConnection(conn, EXEC_ERRORS.notConnected);
    }
    this.listeningPort = null;
  }

  // -------------------------------------------------------------------------
  // State loading/saving
  // -------------------------------------------------------------------------

  private loadOrCreateIdentity(): void {
    const raw = readSecureJsonIfExists(this.identityPath);
    if (raw === null) {
      const generated = generateHostIdentity();
      writeSecureJson(this.identityPath, generated);
      this.identity = generated;
      this.audit(
        null,
        "host_identity",
        null,
        "allowed",
        "created host identity",
      );
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new StateStoreError("invalid_state");
    }
    const obj = raw as Record<string, unknown>;
    const fields = [
      "publicKey",
      "privateKey",
      "agreementPublicKey",
      "agreementPrivateKey",
      "pin",
    ] as const;
    for (const field of fields) {
      if (
        typeof obj[field] !== "string" ||
        (obj[field] as string).length === 0
      ) {
        throw new StateStoreError("invalid_state");
      }
    }
    const identity = {
      publicKey: obj.publicKey as string,
      privateKey: obj.privateKey as string,
      agreementPublicKey: obj.agreementPublicKey as string,
      agreementPrivateKey: obj.agreementPrivateKey as string,
      pin: obj.pin as string,
    };
    if (!verifyHostPin(identity.publicKey, identity.pin)) {
      throw new StateStoreError("invalid_state");
    }
    this.identity = identity;
  }

  private loadOrCreateCertificate(): void {
    const identity = this.requireIdentity();
    const keyPem = pkcs8PemFromBase64Url(identity.privateKey);
    const saved = readSecureFileIfExists(this.certPath);
    if (saved !== null) {
      try {
        const cert = new X509Certificate(saved);
        const spki = Buffer.from(
          cert.publicKey.export({ type: "spki", format: "der" }) as Buffer,
        ).toString("base64url");
        const validTo = Date.parse(cert.validTo);
        if (
          spki === identity.publicKey &&
          validTo > this.now() + 24 * 60 * 60 * 1000 &&
          cert.checkPrivateKey(createPrivateKey(keyPem))
        ) {
          this.hostCertificate = {
            certPem: saved,
            keyPem,
            hostPublicKey: identity.publicKey,
            pin: identity.pin,
          };
          return;
        }
      } catch {
        // Regenerate below.
      }
    }
    const created = createHostCertificate(identity, { now: this.now() });
    writeSecureFile(this.certPath, created.certPem);
    this.hostCertificate = created;
  }

  private loadRecords(): void {
    this.records.clear();
    const raw = readSecureJsonIfExists(this.basesPath);
    if (raw === null) return;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new StateStoreError("invalid_state");
    }
    const stored = raw as Partial<StoredBases>;
    if (stored.version !== 1 || !Array.isArray(stored.records)) {
      throw new StateStoreError("invalid_state");
    }
    for (const item of stored.records) {
      const record = recordFromJson(item);
      if (!record || record.revoked_at !== null) {
        throw new StateStoreError("invalid_state");
      }
      if (this.records.has(record.base_id))
        throw new StateStoreError("invalid_state");
      this.records.set(record.base_id, record);
    }
  }

  private loadCredentials(): void {
    this.credentials.clear();
    const raw = readSecureJsonIfExists(this.credentialsPath);
    if (raw === null) return;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new StateStoreError("invalid_state");
    }
    const stored = raw as Partial<StoredCredentials>;
    if (
      stored.version !== 1 ||
      !stored.credentials ||
      typeof stored.credentials !== "object"
    ) {
      throw new StateStoreError("invalid_state");
    }
    for (const [baseId, credential] of Object.entries(stored.credentials)) {
      if (
        !credential ||
        typeof credential !== "object" ||
        typeof credential.serial !== "string" ||
        typeof credential.fingerprint !== "string" ||
        typeof credential.expiresAt !== "number"
      ) {
        throw new StateStoreError("invalid_state");
      }
      this.credentials.set(baseId, {
        serial: credential.serial,
        fingerprint: credential.fingerprint,
        expiresAt: credential.expiresAt,
      });
    }
  }

  private loadGrants(): void {
    this.grants.clear();
    const raw = readSecureJsonIfExists(this.grantsPath);
    if (raw === null) return;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new StateStoreError("invalid_state");
    }
    const stored = raw as Partial<StoredGrants>;
    if (
      stored.version !== 1 ||
      !stored.grants ||
      typeof stored.grants !== "object"
    ) {
      throw new StateStoreError("invalid_state");
    }
    for (const [baseId, list] of Object.entries(stored.grants)) {
      if (!Array.isArray(list)) throw new StateStoreError("invalid_state");
      const map = new Map<string, HostGrant>();
      for (const grant of list) {
        if (
          !grant ||
          typeof grant !== "object" ||
          typeof grant.grant_id !== "string" ||
          typeof grant.path !== "string" ||
          (grant.mode !== "ro" && grant.mode !== "rw")
        ) {
          throw new StateStoreError("invalid_state");
        }
        map.set(grant.grant_id, {
          grant_id: grant.grant_id,
          path: grant.path,
          mode: grant.mode,
        });
      }
      this.grants.set(baseId, map);
    }
  }

  private persistBases(): void {
    const stored: StoredBases = {
      version: 1,
      records: [...this.records.values()],
    };
    writeSecureJson(this.basesPath, stored);
  }

  private persistCredentials(): void {
    const credentials: Record<string, HostCredential> = {};
    for (const [baseId, credential] of this.credentials)
      credentials[baseId] = credential;
    const stored: StoredCredentials = { version: 1, credentials };
    writeSecureJson(this.credentialsPath, stored);
  }

  private persistGrants(): void {
    const grants: Record<string, HostGrant[]> = {};
    for (const [baseId, map] of this.grants) grants[baseId] = [...map.values()];
    const stored: StoredGrants = { version: 1, grants };
    writeSecureJson(this.grantsPath, stored);
  }

  // -------------------------------------------------------------------------
  // Join line, paired Base status and revocation
  // -------------------------------------------------------------------------

  issueJoin(options: { ttlMs?: number } = {}): HostJoin {
    this.requireIdentity();
    if (!this.started) throw new Error("The host service is not started.");
    const issued = this.joinKeys.issue(
      options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {},
    );
    const bind = this.options.host ?? "127.0.0.1";
    const advertise =
      this.options.advertiseHost ??
      (bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind);
    const hostPart =
      advertise.includes(":") && !advertise.startsWith("[")
        ? `[${advertise}]`
        : advertise;
    const joinLine = buildJoinCommand({
      key: issued.key,
      host: `${hostPart}:${this.port}`,
      pin: this.pin,
    });
    this.audit(
      null,
      "join_key_issued",
      null,
      "allowed",
      "one-time join key issued",
    );
    return {
      joinLine,
      key: issued.key,
      expires_at: issued.expires_at,
      pin: this.pin,
    };
  }

  listBases(): PairedBaseRecord[] {
    return [...this.records.values()].map((record) => ({
      ...record,
      folders: record.folders.map((folder) => ({ ...folder })),
    }));
  }

  getBase(baseId: string): PairedBaseRecord | null {
    const record = this.records.get(baseId);
    if (!record) return null;
    return {
      ...record,
      folders: record.folders.map((folder) => ({ ...folder })),
    };
  }

  grantsFor(baseId: string): HostGrantInfo[] {
    const map = this.grants.get(baseId);
    if (!map) return [];
    return [...map.values()].map((grant) => ({
      grantId: grant.grant_id,
      path: grant.path,
      mode: grant.mode,
    }));
  }

  getStatus(baseId: string): HostBaseStatus | null {
    const record = this.records.get(baseId);
    if (!record) return null;
    const conn = this.connections.get(baseId);
    const now = this.now();
    const connected = Boolean(
      conn && !conn.closed && conn.established && !conn.state.stopped,
    );
    const online =
      connected && conn !== undefined
        ? !isStale(
            conn.state,
            now,
            this.heartbeatIntervalMs * HEARTBEAT_MISSED_LIMIT,
          )
        : false;
    return {
      base_id: record.base_id,
      name: record.name,
      online,
      connected,
      session_id: conn && connected ? conn.sessionId : null,
      policy: record.policy,
      folders: record.folders.map((folder) => ({ ...folder })),
      paired_at: record.paired_at,
      last_seen: record.last_seen,
      revoked_at: record.revoked_at,
      grants: this.grantsFor(baseId),
    };
  }

  async waitForBaseOnline(
    baseId: string,
    timeoutMs = 10_000,
  ): Promise<HostBaseStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = this.getStatus(baseId);
      if (status?.online) return status;
      if (Date.now() >= deadline)
        throw new Error("The Base did not come online in time.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async waitForBaseOffline(baseId: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = this.getStatus(baseId);
      if (!status || !status.online) return;
      if (Date.now() >= deadline)
        throw new Error("The Base did not go offline in time.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async revoke(baseId: string): Promise<void> {
    const record = this.records.get(baseId);
    if (!record) throw new Error("The Base is not paired.");
    const conn = this.connections.get(baseId);
    if (conn) {
      if (!conn.closed) {
        try {
          conn.channel.sendControl({
            type: "revoke",
            base_id: baseId,
            reason: "revoked on host",
          });
        } catch {
          // The channel is already closed; revoke still takes effect locally.
        }
      }
      this.failPending(conn, EXEC_ERRORS.revoked);
      this.closeConnection(conn, EXEC_ERRORS.revoked);
      try {
        conn.channel.close();
      } catch {
        // Already closed.
      }
      const socket = conn.socket;
      setTimeout(() => {
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
      }, 75).unref?.();
    }
    this.records.delete(baseId);
    this.credentials.delete(baseId);
    this.grants.delete(baseId);
    this.persistBases();
    this.persistCredentials();
    this.persistGrants();
    this.audit(baseId, "revoke", null, "allowed", "Base revoked on host");
    this.emit({ type: "revoked", baseId, name: record.name });
    this.emit({
      type: "base",
      baseId,
      name: record.name,
      online: false,
      sessionId: null,
    });
  }

  async stopAll(baseId: string): Promise<void> {
    const record = this.records.get(baseId);
    if (!record) throw new Error("The Base is not paired.");
    const conn = this.connections.get(baseId);
    const now = this.now();
    this.audit(
      baseId,
      "stop_all",
      null,
      "allowed",
      "stop everything requested",
    );
    if (!conn || conn.closed) {
      this.emit({ type: "stopped", baseId });
      return;
    }
    stopEverything(conn.state, now);
    try {
      if (conn.established) {
        conn.channel.sendControl({
          type: "stop_all",
          reason: "host stop everything",
        });
      }
    } catch {
      // Channel closing.
    }
    this.failPending(conn, EXEC_ERRORS.stopped);
    this.closeConnection(conn, EXEC_ERRORS.stopped);
    try {
      conn.channel.close();
    } catch {
      // Already closed.
    }
    const socket = conn.socket;
    setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }, 150).unref?.();
    this.emit({ type: "stopped", baseId });
    this.emit({
      type: "base",
      baseId,
      name: record.name,
      online: false,
      sessionId: null,
    });
  }

  /** Host-side policy change over a live session; applies after policy_ack. */
  async setPolicy(
    baseId: string,
    policy: BasePolicy,
  ): Promise<{ ok: boolean; error?: string }> {
    const record = this.records.get(baseId);
    if (!record) return { ok: false, error: "The Base is not paired." };
    if (!BASE_POLICY_LIST.includes(policy))
      return { ok: false, error: "The policy is not valid." };
    const conn = this.connections.get(baseId);
    if (!conn || conn.closed || !conn.established) {
      return { ok: false, error: EXEC_ERRORS.notConnected };
    }
    const result = await new Promise<{ ok: boolean; error?: string }>(
      (resolve) => {
        const timer = setTimeout(() => {
          if (conn.pendingPolicyAck?.policy === policy)
            conn.pendingPolicyAck = undefined;
          resolve({
            ok: false,
            error: "The Base did not answer the policy change.",
          });
        }, this.requestTimeoutMs);
        conn.pendingPolicyAck = {
          policy,
          timer,
          resolve: (r) => {
            clearTimeout(timer);
            resolve(r);
          },
        };
        try {
          conn.channel.sendControl({
            type: "set_policy",
            base_id: baseId,
            policy,
          });
        } catch {
          clearTimeout(timer);
          conn.pendingPolicyAck = undefined;
          resolve({ ok: false, error: EXEC_ERRORS.notConnected });
        }
      },
    );
    if (result.ok) {
      setRecordPolicy(record, policy);
      conn.state.policy = policy;
      this.persistBases();
      this.audit(baseId, "set_policy", null, "allowed", `policy ${policy}`);
    } else {
      this.audit(
        baseId,
        "set_policy",
        null,
        "denied",
        `policy ${policy} refused`,
      );
    }
    return result;
  }

  /** Drop the live socket without revoking, to test reconnect. */
  dropConnection(baseId: string): void {
    const conn = this.connections.get(baseId);
    if (!conn) return;
    this.failPending(conn, EXEC_ERRORS.notConnected);
    try {
      conn.socket.destroy();
    } catch {
      // Already closed.
    }
  }

  auditEntries(): HostAuditRecord[] {
    return [...this.auditMemory];
  }

  readAuditFromDisk(): HostAuditRecord[] {
    try {
      return readAuditJsonl<HostAuditRecord>(this.auditPath);
    } catch {
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // TLS listener callbacks: client authorization, pairing, sessions
  // -------------------------------------------------------------------------

  private authorizeClient(info: ClientCertInfo): boolean {
    if (!info.commonName.startsWith(HOST_CLIENT_CERT_PREFIX)) return false;
    const baseId = info.commonName.slice(HOST_CLIENT_CERT_PREFIX.length);
    const record = this.records.get(baseId);
    if (!record || record.revoked_at !== null) return false;
    const credential = this.credentials.get(baseId);
    if (!credential) return false;
    if (credential.expiresAt <= this.now()) return false;
    const fingerprint = createHash("sha256").update(info.rawDer).digest("hex");
    if (fingerprint !== credential.fingerprint) return false;
    if (
      normalizeSerial(info.serialNumber) !== normalizeSerial(credential.serial)
    )
      return false;
    return true;
  }

  private handlePairConnection(socket: TLSSocket): void {
    let ctx: PairingContext | null = null;
    let stage: "pair_request" | "safety" | "grant" | "policy_ack" | "done" =
      "pair_request";
    let decided = false;
    const overallTimer = setTimeout(() => {
      if (!decided)
        failPair(null, "invalid_request", "Pairing timed out.", true);
    }, PAIRING_TIMEOUT_MS);
    overallTimer.unref?.();

    const cleanup = () => {
      if (decided) return;
      decided = true;
      clearTimeout(overallTimer);
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      setTimeout(() => {
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
      }, 50).unref?.();
    };

    const failPair = (
      baseId: string | null,
      code: string,
      message: string,
      notify: boolean,
    ) => {
      if (decided) return;
      if (notify) {
        try {
          channel.sendControl({
            type: "error",
            code: code.slice(0, 64),
            message: message.slice(0, 300),
          });
        } catch {
          // Channel already closed.
        }
      }
      this.audit(baseId, "pair", null, "denied", `refused: ${code}`);
      this.emit({ type: "pairing_denied", code, message });
      cleanup();
    };

    const channel = new FrameChannel({
      stream: socket,
      role: "host",
      onControl: (frame) => {
        try {
          handleControl(frame);
        } catch (error) {
          failPair(
            ctx?.record.base_id ?? null,
            "invalid_request",
            errorMessage(error, FIXED_INVALID),
            true,
          );
        }
      },
      onError: () => {
        cleanup();
      },
      onClose: () => {
        cleanup();
      },
    });
    socket.on("error", () => {
      cleanup();
    });

    const hostConfirm = (phrase: string, baseName: string): void => {
      let result: boolean | Promise<boolean>;
      try {
        result = this.options.confirmSafetyPhrase
          ? this.options.confirmSafetyPhrase(phrase, baseName)
          : false;
      } catch {
        result = false;
      }
      Promise.resolve(result)
        .then((ok) => {
          if (decided || !ctx) return;
          ctx.hostConfirmed = ok === true;
          maybeAskFolder();
        })
        .catch(() => {
          if (decided || !ctx) return;
          ctx.hostConfirmed = false;
          maybeAskFolder();
        });
    };

    const maybeAskFolder = () => {
      if (!ctx || stage !== "safety") return;
      if (ctx.hostConfirmed === null || ctx.workerConfirmed === null) return;
      if (!ctx.hostConfirmed || !ctx.workerConfirmed) {
        failPair(
          ctx.record.base_id,
          "safety_phrase_mismatch",
          "The safety phrases do not match. Stop and revoke the Base on the desktop.",
          true,
        );
        return;
      }
      const reqId = `fold-${randomBytes(6).toString("hex")}`;
      ctx.folderReqId = reqId;
      stage = "grant";
      try {
        channel.sendControl({
          type: "folder_request",
          req_id: reqId,
          candidate_path: ctx.cwd,
          mode: "rw",
        });
      } catch {
        failPair(ctx.record.base_id, "invalid_request", FIXED_INVALID, false);
      }
    };

    const handleControl = (frame: ControlFrame): void => {
      if (stage === "pair_request") {
        if (frame.type === "error") {
          failPair(
            null,
            "invalid_request",
            "The worker refused pairing.",
            false,
          );
          return;
        }
        if (frame.type !== "pair_request") {
          failPair(null, "invalid_request", FIXED_INVALID, true);
          return;
        }
        const request = {
          type: "pair_request" as const,
          proto: "mars-base/1",
          join_key: frame.join_key as string,
          worker_public_key: frame.worker_public_key as string,
          worker_agreement_public_key:
            frame.worker_agreement_public_key as string,
          device_name: frame.device_name as string,
          nonce: frame.nonce as string,
          ...(typeof frame.os === "string" ? { os: frame.os } : {}),
          ...(typeof frame.arch === "string" ? { arch: frame.arch } : {}),
          ...(typeof frame.worker_version === "string"
            ? { worker_version: frame.worker_version }
            : {}),
        };
        const proposedName =
          typeof frame.base_name === "string" &&
          /^[A-Za-z0-9 ._-]{1,48}$/.test(frame.base_name)
            ? frame.base_name
            : undefined;
        const accepted = acceptPairRequest({
          hostIdentity: this.requireIdentity(),
          store: this.joinKeys,
          request,
          nowMs: this.now(),
          ...(proposedName !== undefined ? { baseName: proposedName } : {}),
        });
        if (!accepted.ok) {
          failPair(null, accepted.error, accepted.message, true);
          return;
        }
        const baseId = accepted.accept.base_id;
        const hostCertificate = this.hostCertificate;
        if (!hostCertificate) {
          failPair(
            null,
            "invalid_key",
            "The host identity is not ready.",
            true,
          );
          return;
        }
        let clientCert: ReturnType<typeof createClientCertificate>;
        try {
          clientCert = createClientCertificate({
            hostIdentity: this.requireIdentity(),
            hostKeyPem: hostCertificate.keyPem,
            baseId,
            now: this.now(),
          });
        } catch {
          failPair(
            baseId,
            "invalid_key",
            "The client certificate could not be created.",
            true,
          );
          return;
        }
        const certFingerprint = certificateFingerprint(clientCert.certPem);
        const credential: HostCredential = {
          serial: clientCert.serial,
          fingerprint: certFingerprint,
          expiresAt: clientCert.expiresAt,
        };
        try {
          channel.sendControl({
            ...accepted.accept,
            client_cert: clientCert.certPem,
            client_key: clientCert.keyPem,
            client_cert_expires_at: clientCert.expiresAt,
          });
        } catch {
          failPair(baseId, "invalid_request", FIXED_INVALID, false);
          return;
        }
        ctx = {
          record: accepted.record,
          sessionId: accepted.accept.session_id,
          credential,
          cwd: isAbsolutePathLike(frame.cwd) ? (frame.cwd as string) : "/",
          phrase: accepted.accept.safety_phrase,
          baseName: accepted.accept.base_name,
          hostConfirmed: null,
          workerConfirmed: null,
          folderReqId: null,
          grant: null,
          policy: this.options.defaultPolicy ?? "read_write",
        };
        stage = "safety";
        this.emit({
          type: "safety_phrase",
          baseName: accepted.accept.base_name,
          phrase: accepted.accept.safety_phrase,
        });
        hostConfirm(accepted.accept.safety_phrase, accepted.accept.base_name);
        return;
      }

      if (stage === "safety") {
        if (!ctx) return;
        if (frame.type === "error") {
          failPair(
            ctx.record.base_id,
            "invalid_request",
            "The worker refused pairing.",
            false,
          );
          return;
        }
        if (frame.type !== "safety_confirm") {
          failPair(ctx.record.base_id, "invalid_request", FIXED_INVALID, true);
          return;
        }
        if (frame.session_id !== ctx.sessionId) {
          failPair(ctx.record.base_id, "invalid_request", FIXED_INVALID, true);
          return;
        }
        ctx.workerConfirmed = frame.ok === true;
        maybeAskFolder();
        return;
      }

      if (stage === "grant") {
        if (!ctx) return;
        if (frame.type === "error") {
          failPair(
            ctx.record.base_id,
            "invalid_request",
            "The worker refused pairing.",
            false,
          );
          return;
        }
        if (frame.type !== "grant_folder" || frame.req_id !== ctx.folderReqId) {
          failPair(ctx.record.base_id, "invalid_request", FIXED_INVALID, true);
          return;
        }
        if (frame.allowed === true) {
          const path = frame.path;
          const mode = frame.mode;
          const grantId = frame.grant_id;
          if (
            typeof path !== "string" ||
            (mode !== "ro" && mode !== "rw") ||
            typeof grantId !== "string" ||
            !/^[A-Za-z0-9_.:-]{1,64}$/.test(grantId)
          ) {
            failPair(
              ctx.record.base_id,
              "invalid_folder",
              "The folder grant is not valid.",
              true,
            );
            return;
          }
          try {
            grantFolder(
              ctx.record,
              path,
              mode,
              new Date(this.now()).toISOString(),
              { allowSensitive: true },
            );
          } catch {
            failPair(
              ctx.record.base_id,
              "invalid_folder",
              "The folder grant is not valid.",
              true,
            );
            return;
          }
          ctx.grant = { grant_id: grantId, path, mode };
          this.audit(
            ctx.record.base_id,
            "grant_folder",
            null,
            "allowed",
            `folder granted (${mode})`,
          );
        } else {
          ctx.grant = null;
          this.audit(
            ctx.record.base_id,
            "grant_folder",
            null,
            "denied",
            "folder denied at Base",
          );
        }
        stage = "policy_ack";
        try {
          channel.sendControl({
            type: "set_policy",
            base_id: ctx.record.base_id,
            policy: ctx.policy,
          });
        } catch {
          failPair(
            ctx.record.base_id,
            "invalid_policy",
            "The policy could not be sent.",
            false,
          );
        }
        return;
      }

      if (stage === "policy_ack") {
        if (!ctx) return;
        if (frame.type === "error") {
          failPair(
            ctx.record.base_id,
            "invalid_policy",
            "The worker refused the policy.",
            false,
          );
          return;
        }
        if (
          frame.type !== "policy_ack" ||
          frame.base_id !== ctx.record.base_id ||
          frame.policy !== ctx.policy
        ) {
          failPair(
            ctx.record.base_id,
            "invalid_policy",
            "The policy acknowledgement is not valid.",
            true,
          );
          return;
        }
        if (frame.ok !== true) {
          failPair(
            ctx.record.base_id,
            "invalid_policy",
            "The Base refused the policy.",
            false,
          );
          return;
        }
        const record = ctx.record;
        try {
          setRecordPolicy(record, ctx.policy);
        } catch {
          failPair(
            record.base_id,
            "invalid_policy",
            "The policy is not valid.",
            true,
          );
          return;
        }
        record.last_seen = new Date(this.now()).toISOString();
        this.records.set(record.base_id, record);
        this.credentials.set(record.base_id, ctx.credential);
        const grantMap = new Map<string, HostGrant>();
        if (ctx.grant) grantMap.set(ctx.grant.grant_id, ctx.grant);
        this.grants.set(record.base_id, grantMap);
        this.persistBases();
        this.persistCredentials();
        this.persistGrants();
        this.audit(record.base_id, "pair", null, "allowed", "Base paired");
        this.emit({
          type: "paired",
          baseId: record.base_id,
          name: record.name,
          policy: record.policy,
          folders: record.folders.map((folder) => ({ ...folder })),
        });
        stage = "done";
        decided = true;
        clearTimeout(overallTimer);
        try {
          channel.close();
        } catch {
          // Already closed.
        }
        setTimeout(() => {
          try {
            socket.destroy();
          } catch {
            // Already closed.
          }
        }, 50).unref?.();
        return;
      }
    };
  }

  private handleSessionConnection(
    socket: TLSSocket,
    info: ClientCertInfo,
  ): void {
    const baseId = info.commonName.slice(HOST_CLIENT_CERT_PREFIX.length);
    const record = this.records.get(baseId);
    if (!record || record.revoked_at !== null) {
      socket.destroy();
      return;
    }
    const previous = this.connections.get(baseId);
    if (previous) {
      // Fresh handshake replaces the old link; cancel its pending work first.
      this.failPending(previous, EXEC_ERRORS.notConnected);
      this.closeConnection(previous, EXEC_ERRORS.notConnected);
      try {
        previous.socket.destroy();
      } catch {
        // Already closed.
      }
    }
    const now = this.now();
    const session = createBaseSession(record, now);
    if (!session.ok) {
      socket.destroy();
      return;
    }
    const sessionId = randomBytes(16).toString("hex");
    const ephemeral = generateAgreementKeyPair();
    const conn: HostConnection = {
      baseId,
      sessionId,
      socket,
      channel: null as unknown as FrameChannel,
      state: session.state,
      established: false,
      ephemeralPrivateKey: ephemeral.privateKey,
      lastInboundAt: now,
      pendingFs: new Map(),
      pendingExec: new Map(),
      closed: false,
      budget: new TransferBudget(),
      inFlight: new InFlightTracker(),
    };
    conn.state.session_id = sessionId;
    conn.state.policy = record.policy;
    conn.state.folders = record.folders.map((folder) => ({ ...folder }));
    setLocalConsent(conn.state, true, LOCAL_USER, now);
    const channel = new FrameChannel({
      stream: socket,
      role: "host",
      onControl: (frame) => {
        try {
          this.handleSessionControl(conn, frame);
        } catch {
          this.closeConnection(conn, FIXED_INVALID);
          try {
            socket.destroy();
          } catch {
            // Already closed.
          }
        }
      },
      onChunk: (chunk) => {
        try {
          this.handleSessionChunk(conn, chunk);
        } catch {
          this.closeConnection(conn, FIXED_INVALID);
          try {
            socket.destroy();
          } catch {
            // Already closed.
          }
        }
      },
      onError: () => {
        this.closeConnection(conn, EXEC_ERRORS.notConnected);
      },
      onClose: () => {
        this.closeConnection(conn, EXEC_ERRORS.notConnected);
      },
    });
    conn.channel = channel;
    this.connections.set(baseId, conn);
    socket.on("error", () => {
      this.closeConnection(conn, EXEC_ERRORS.notConnected);
    });

    let hello: ReturnType<typeof createHello>;
    try {
      hello = createHello({
        role: "host",
        baseId,
        sessionId,
        identityPrivateKey: this.requireIdentity().privateKey,
        agreementPublicKey: ephemeral.publicKey,
      });
    } catch {
      socket.destroy();
      return;
    }
    try {
      channel.sendControl({
        type: "hello",
        ...hello,
        proto_version: PROTO_VERSION,
        caps: ["files", "exec", "sealed"],
      });
    } catch {
      socket.destroy();
      return;
    }
  }

  private handleSessionControl(
    conn: HostConnection,
    frame: ControlFrame,
  ): void {
    if (conn.closed) return;
    const now = this.now();
    if (!conn.established) {
      if (frame.type !== "hello") {
        this.closeSession(conn, "invalid_frame", FIXED_INVALID, true);
        return;
      }
      const record = this.records.get(conn.baseId);
      if (!record || conn.ephemeralPrivateKey === null) {
        this.closeSession(conn, "revoked", EXEC_ERRORS.revoked, false);
        return;
      }
      const ok = verifyHello({
        frame: frame as unknown as Record<string, unknown>,
        role: "worker",
        expectedBaseId: conn.baseId,
        expectedSessionId: conn.sessionId,
        expectedIdentityPublicKey: record.desktop_public_key,
      });
      if (!ok) {
        this.audit(
          conn.baseId,
          "session_hello",
          null,
          "denied",
          "refused: bad worker hello",
        );
        this.closeSession(
          conn,
          "bad_signature",
          "The session hello is not valid.",
          true,
        );
        return;
      }
      let sessionKey: string;
      try {
        sessionKey = deriveHelloSessionKey({
          localAgreementPrivateKey: conn.ephemeralPrivateKey,
          peerAgreementPublicKey: frame.agreement_public_key as string,
          sessionId: conn.sessionId,
          baseId: conn.baseId,
        });
      } catch {
        this.closeSession(
          conn,
          "invalid_key",
          "The session key could not be derived.",
          true,
        );
        return;
      }
      conn.ephemeralPrivateKey = null;
      try {
        conn.channel.enableSession(conn.sessionId, sessionKey);
      } catch {
        this.closeSession(
          conn,
          "invalid_key",
          "The session could not start.",
          true,
        );
        return;
      }
      conn.established = true;
      conn.lastInboundAt = now;
      conn.state.session_id = conn.sessionId;
      heartbeat(conn.state, now);
      record.last_seen = new Date(now).toISOString();
      this.audit(
        conn.baseId,
        "session_hello",
        null,
        "allowed",
        "Base session established",
      );
      this.startConnectionTimers(conn);
      try {
        conn.channel.sendControl({ type: "heartbeat", ts: now, role: "host" });
      } catch {
        // The close handler will run.
      }
      this.emit({
        type: "base",
        baseId: conn.baseId,
        name: record.name,
        online: true,
        sessionId: conn.sessionId,
      });
      return;
    }

    conn.lastInboundAt = now;
    if (frame.type !== "heartbeat") {
      // Valid sealed traffic also shows the link is alive.
      conn.state.last_heartbeat_at = now;
    }
    switch (frame.type) {
      case "heartbeat": {
        conn.state.last_heartbeat_at = now;
        conn.state.connected = true;
        break;
      }
      case "fs_result": {
        this.handleFsResult(conn, frame);
        break;
      }
      case "exec_pending": {
        this.handleExecPending(conn, frame);
        break;
      }
      case "exec_output": {
        this.handleExecOutput(conn, frame);
        break;
      }
      case "exec_denied": {
        this.handleExecDenied(conn, frame);
        break;
      }
      case "policy_ack": {
        const pending = conn.pendingPolicyAck;
        if (
          !pending ||
          frame.base_id !== conn.baseId ||
          frame.policy !== pending.policy
        ) {
          this.closeSession(conn, "invalid_frame", FIXED_INVALID, true);
          return;
        }
        conn.pendingPolicyAck = undefined;
        pending.resolve({
          ok: frame.ok === true,
          ...(frame.ok === true
            ? {}
            : { error: "The Base refused the policy change." }),
        });
        break;
      }
      case "error": {
        const reqId = typeof frame.req_id === "string" ? frame.req_id : null;
        if (reqId) {
          const fs = conn.pendingFs.get(reqId);
          if (fs) {
            clearTimeout(fs.timer);
            conn.pendingFs.delete(reqId);
            conn.inFlight.release(reqId);
            fs.reject(new Error("The Base refused the request."));
          }
          const exec = conn.pendingExec.get(reqId);
          if (exec) {
            // resolve() is finish(): it clears the timer, deletes the pending
            // record, releases the slot and settles the outer promise.
            exec.resolve({
              ok: false,
              req_id: exec.reqId,
              error: FIXED_DENIED,
              denied: true,
            });
          }
        }
        break;
      }
      case "revoke": {
        // A worker can ask to revoke; the host treats it as a local revoke.
        if (frame.base_id === conn.baseId) {
          void this.revoke(conn.baseId);
        }
        break;
      }
      default: {
        // Pairing-only or unexpected frame on a sealed session: fail closed.
        this.closeSession(conn, "invalid_frame", FIXED_INVALID, true);
      }
    }
  }

  private startConnectionTimers(conn: HostConnection): void {
    const interval = Math.max(20, this.heartbeatIntervalMs);
    conn.heartbeatTimer = setInterval(() => {
      if (conn.closed || !conn.established) return;
      try {
        conn.channel.sendControl({
          type: "heartbeat",
          ts: this.now(),
          role: "host",
        });
      } catch {
        this.closeConnection(conn, EXEC_ERRORS.notConnected);
      }
    }, interval);
    conn.heartbeatTimer.unref?.();
    conn.staleTimer = setInterval(() => {
      if (conn.closed || !conn.established) return;
      if (this.now() - conn.lastInboundAt > interval * HEARTBEAT_MISSED_LIMIT) {
        this.audit(
          conn.baseId,
          "session_stale",
          null,
          "denied",
          "offline: missed heartbeats",
        );
        this.closeConnection(conn, EXEC_ERRORS.notConnected);
        try {
          conn.socket.destroy();
        } catch {
          // Already closed.
        }
      }
    }, interval);
    conn.staleTimer.unref?.();
  }

  private closeSession(
    conn: HostConnection,
    code: string,
    message: string,
    notify: boolean,
  ): void {
    if (!conn.closed && notify && conn.established) {
      try {
        conn.channel.sendControl({ type: "error", code, message });
      } catch {
        // Channel closing.
      }
    }
    this.closeConnection(conn, message);
    try {
      conn.socket.destroy();
    } catch {
      // Already closed.
    }
  }

  private closeConnection(conn: HostConnection, reason: string): void {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
    if (conn.staleTimer) clearInterval(conn.staleTimer);
    if (conn.pendingPolicyAck) {
      clearTimeout(conn.pendingPolicyAck.timer);
      conn.pendingPolicyAck.resolve({
        ok: false,
        error: EXEC_ERRORS.notConnected,
      });
      conn.pendingPolicyAck = undefined;
    }
    disconnect(conn.state);
    this.failPending(conn, reason);
    if (this.connections.get(conn.baseId) === conn) {
      this.connections.delete(conn.baseId);
    }
    const record = this.records.get(conn.baseId);
    if (record) {
      record.last_seen = new Date(this.now()).toISOString();
      try {
        this.persistBases();
      } catch {
        // State writes fail closed elsewhere; the audit still records the event.
      }
      if (conn.established) {
        this.audit(conn.baseId, "disconnect", null, "allowed", "Base offline");
        this.emit({
          type: "base",
          baseId: conn.baseId,
          name: record.name,
          online: false,
          sessionId: null,
        });
      }
    }
  }

  private failPending(conn: HostConnection, reason: string): void {
    for (const pending of conn.pendingFs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      conn.inFlight.release(pending.reqId);
    }
    conn.pendingFs.clear();
    for (const exec of conn.pendingExec.values()) {
      clearTimeout(exec.timer);
      exec.abortCleanup?.();
      exec.resolve({ ok: false, req_id: exec.reqId, error: reason });
      conn.inFlight.release(exec.reqId);
    }
    conn.pendingExec.clear();
    conn.budget = new TransferBudget();
  }

  // -------------------------------------------------------------------------
  // File operations
  // -------------------------------------------------------------------------

  private requireConnection(baseId: string): HostConnection {
    const conn = this.connections.get(baseId);
    if (!conn || conn.closed || !conn.established) {
      throw new Error(EXEC_ERRORS.notConnected);
    }
    const status = this.getStatus(baseId);
    if (!status?.online) throw new Error(EXEC_ERRORS.notConnected);
    return conn;
  }

  private sendFs(
    conn: HostConnection,
    frame: OutControl,
    kind: "control" | "read" = "control",
  ): Promise<ControlFrame> {
    const reqId = frame.req_id as string;
    if (!reqId) throw new Error(FIXED_INVALID);
    try {
      conn.inFlight.acquire(reqId);
    } catch {
      return Promise.reject(
        new Error("This Base has too many requests in flight."),
      );
    }
    return new Promise<ControlFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = conn.pendingFs.get(reqId);
        if (pending) {
          conn.pendingFs.delete(reqId);
          conn.inFlight.release(reqId);
          reject(new Error("The Base did not answer in time."));
        }
      }, this.requestTimeoutMs);
      timer.unref?.();
      const pending: PendingFs = { reqId, kind, resolve, reject, timer };
      conn.pendingFs.set(reqId, pending);
      try {
        conn.channel.sendControl(frame);
      } catch {
        clearTimeout(timer);
        conn.pendingFs.delete(reqId);
        conn.inFlight.release(reqId);
        reject(new Error(EXEC_ERRORS.notConnected));
      }
    });
  }

  private handleFsResult(conn: HostConnection, frame: ControlFrame): void {
    const reqId = typeof frame.req_id === "string" ? frame.req_id : "";
    const pending = conn.pendingFs.get(reqId);
    if (!pending) return;
    if (frame.ok !== true) {
      clearTimeout(pending.timer);
      conn.pendingFs.delete(reqId);
      conn.inFlight.release(reqId);
      pending.reject(new Error(fixedFsError(frame.error)));
      return;
    }
    if (pending.kind === "control") {
      clearTimeout(pending.timer);
      conn.pendingFs.delete(reqId);
      conn.inFlight.release(reqId);
      pending.resolve(frame);
      return;
    }
    const size = frame.size;
    const sha = frame.sha256;
    if (
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > MAX_FILE_TRANSFER_BYTES ||
      typeof sha !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha)
    ) {
      clearTimeout(pending.timer);
      conn.pendingFs.delete(reqId);
      conn.inFlight.release(reqId);
      pending.reject(new Error(FIXED_INVALID));
      return;
    }
    pending.expectedSha = sha;
    try {
      pending.receiver = new ChunkReceiver({
        reqId,
        expectedSize: size,
        maxBytes: MAX_FILE_TRANSFER_BYTES,
      });
    } catch {
      clearTimeout(pending.timer);
      conn.pendingFs.delete(reqId);
      conn.inFlight.release(reqId);
      pending.reject(new Error(FIXED_INVALID));
    }
  }

  private handleSessionChunk(conn: HostConnection, chunk: ReceivedChunk): void {
    if (!conn.established) throw new Error(FIXED_INVALID);
    const pending = conn.pendingFs.get(chunk.req_id);
    if (!pending || pending.kind !== "read" || !pending.receiver) {
      throw new Error(FIXED_INVALID);
    }
    try {
      conn.budget.add(chunk.req_id, chunk.data.length);
      pending.receiver.push(chunk);
    } catch {
      clearTimeout(pending.timer);
      conn.pendingFs.delete(chunk.req_id);
      conn.inFlight.release(chunk.req_id);
      pending.reject(
        new Error("The file transfer failed a hash or size check."),
      );
      throw new Error("chunk_failed");
    }
    if (pending.receiver.isFinished) {
      try {
        const assembled = pending.receiver.finish(pending.expectedSha);
        clearTimeout(pending.timer);
        conn.pendingFs.delete(chunk.req_id);
        conn.inFlight.release(chunk.req_id);
        pending.resolve({
          proto: "mars-base/1",
          type: "fs_result",
          seq: 0,
          req_id: chunk.req_id,
          ok: true,
          sha256: assembled.sha256,
          size: assembled.size,
          data: assembled.data,
        } as ControlFrame);
      } catch {
        clearTimeout(pending.timer);
        conn.pendingFs.delete(chunk.req_id);
        conn.inFlight.release(chunk.req_id);
        pending.reject(
          new Error("The file transfer failed a hash or size check."),
        );
        throw new Error("chunk_failed");
      }
    }
  }

  async list(
    baseId: string,
    grantId: string,
    relPath: string,
  ): Promise<BaseListEntry[]> {
    const conn = this.requireConnection(baseId);
    this.requireGrant(baseId, grantId);
    if (!isSafeRelPath(relPath)) throw new Error(FIXED_INVALID);
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(conn, {
      type: "fs_list",
      req_id: reqId,
      grant_id: grantId,
      rel_path: relPath,
    });
    if (!Array.isArray(frame.entries)) return [];
    return frame.entries as BaseListEntry[];
  }

  async read(
    baseId: string,
    grantId: string,
    relPath: string,
    options: { offset?: number; len?: number } = {},
  ): Promise<{ text: string; sha256: string; bytes: number }> {
    const conn = this.requireConnection(baseId);
    this.requireGrant(baseId, grantId);
    if (!isSafeRelPath(relPath)) throw new Error(FIXED_INVALID);
    const offset = options.offset ?? 0;
    const len = options.len ?? MAX_FILE_BYTES;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(len) ||
      len <= 0
    ) {
      throw new Error(FIXED_INVALID);
    }
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(
      conn,
      {
        type: "fs_read",
        req_id: reqId,
        grant_id: grantId,
        rel_path: relPath,
        offset,
        len,
      },
      "read",
    );
    const data = frame.data as Buffer | undefined;
    if (!Buffer.isBuffer(data)) throw new Error(FIXED_INVALID);
    return {
      text: data.toString("utf8"),
      sha256: frame.sha256 as string,
      bytes: data.length,
    };
  }

  async write(
    baseId: string,
    grantId: string,
    relPath: string,
    text: string,
    options: HostWriteOptions = {},
  ): Promise<{
    sha256: string;
    bytes: number;
    changed: boolean;
    treeHash: string | null;
  }> {
    const conn = this.requireConnection(baseId);
    this.requireGrant(baseId, grantId);
    if (!isSafeRelPath(relPath)) throw new Error(FIXED_INVALID);
    if (typeof text !== "string") throw new Error(FIXED_INVALID);
    const data = Buffer.from(text, "utf8");
    if (data.length > MAX_FILE_BYTES) {
      throw new Error("The file is larger than the 256 KiB limit.");
    }
    const mode =
      options.mode ?? (options.expectedSha256 ? "replace" : "create");
    if (mode === "replace" && typeof options.expectedSha256 !== "string") {
      throw new Error("The expected hash is required to replace a file.");
    }
    if (
      options.expectedSha256 !== undefined &&
      !/^[0-9a-f]{64}$/.test(options.expectedSha256)
    ) {
      throw new Error(FIXED_INVALID);
    }
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    try {
      conn.inFlight.acquire(reqId);
    } catch {
      throw new Error("This Base has too many requests in flight.");
    }
    const sent = this.sendFs(conn, {
      type: "fs_write",
      req_id: reqId,
      grant_id: grantId,
      rel_path: relPath,
      mode,
      size: data.length,
      ...(options.expectedSha256 !== undefined
        ? { expected_sha256: options.expectedSha256 }
        : {}),
    });
    // Send chunks after the write control frame so the worker knows the request.
    try {
      let offset = 0;
      const pieces = splitFileChunks(data, MAX_CHUNK_BYTES);
      for (let index = 0; index < pieces.length; index++) {
        const piece = pieces[index]!;
        const final = index === pieces.length - 1;
        conn.budget.add(reqId, piece.length);
        conn.channel.sendChunk({
          reqId,
          offset,
          data: piece,
          final,
        });
        offset += piece.length;
      }
    } catch {
      const pending = conn.pendingFs.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        conn.pendingFs.delete(reqId);
      }
      conn.inFlight.release(reqId);
      throw new Error(EXEC_ERRORS.notConnected);
    }
    const frame = await sent;
    return {
      sha256: typeof frame.sha256 === "string" ? frame.sha256 : sha256Hex(data),
      bytes: typeof frame.size === "number" ? frame.size : data.length,
      changed: frame.changed !== false,
      treeHash: typeof frame.tree_hash === "string" ? frame.tree_hash : null,
    };
  }

  async diff(baseId: string): Promise<{ files: BaseDiffFile[] }> {
    const conn = this.requireConnection(baseId);
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(conn, { type: "fs_diff", req_id: reqId });
    return {
      files: Array.isArray(frame.files) ? (frame.files as BaseDiffFile[]) : [],
    };
  }

  async treeHash(baseId: string): Promise<string> {
    const conn = this.requireConnection(baseId);
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(conn, { type: "fs_tree", req_id: reqId });
    if (typeof frame.tree_hash !== "string") throw new Error(FIXED_INVALID);
    return frame.tree_hash;
  }

  async snapshot(
    baseId: string,
  ): Promise<{ snapshotId: string; fileCount: number; treeHash: string }> {
    const conn = this.requireConnection(baseId);
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(conn, {
      type: "fs_snapshot",
      req_id: reqId,
    });
    if (typeof frame.snapshot_id !== "string") throw new Error(FIXED_INVALID);
    return {
      snapshotId: frame.snapshot_id,
      fileCount: typeof frame.file_count === "number" ? frame.file_count : 0,
      treeHash: typeof frame.tree_hash === "string" ? frame.tree_hash : "",
    };
  }

  async restore(
    baseId: string,
    snapshotId: string,
  ): Promise<{ restored: number; deleted: number; treeHash: string }> {
    const conn = this.requireConnection(baseId);
    if (
      typeof snapshotId !== "string" ||
      snapshotId.length === 0 ||
      snapshotId.length > 64
    ) {
      throw new Error(FIXED_INVALID);
    }
    const reqId = `fs-${randomBytes(8).toString("hex")}`;
    const frame = await this.sendFs(conn, {
      type: "fs_restore",
      req_id: reqId,
      snapshot_id: snapshotId,
    });
    return {
      restored: typeof frame.restored === "number" ? frame.restored : 0,
      deleted: typeof frame.deleted === "number" ? frame.deleted : 0,
      treeHash: typeof frame.tree_hash === "string" ? frame.tree_hash : "",
    };
  }

  private requireGrant(baseId: string, grantId: string): HostGrant {
    const grant = this.grants.get(baseId)?.get(grantId);
    if (!grant) throw new Error("The folder grant is not valid.");
    return grant;
  }

  private findGrantForCwd(
    baseId: string,
    cwd: string,
    grantId?: string,
  ): HostGrant {
    const map = this.grants.get(baseId);
    if (!map)
      throw new Error("The working folder must be inside a granted folder.");
    const within = (root: string, candidate: string): boolean => {
      if (candidate === root) return true;
      const prefix = root.endsWith("/") ? root : `${root}/`;
      return candidate.startsWith(prefix);
    };
    if (grantId !== undefined) {
      const grant = map.get(grantId);
      if (!grant || !within(grant.path, cwd)) {
        throw new Error("The working folder must be inside a granted folder.");
      }
      return grant;
    }
    for (const grant of map.values()) {
      if (within(grant.path, cwd)) return grant;
    }
    throw new Error("The working folder must be inside a granted folder.");
  }

  // -------------------------------------------------------------------------
  // Execute
  // -------------------------------------------------------------------------

  async execute(
    baseId: string,
    input: HostExecInput,
    options: HostExecOptions = {},
  ): Promise<HostExecResult> {
    let conn: HostConnection;
    try {
      conn = this.requireConnection(baseId);
    } catch (error) {
      return {
        ok: false,
        req_id: null,
        error: errorMessage(error, EXEC_ERRORS.notConnected),
      };
    }
    const record = this.records.get(baseId);
    if (!record) return { ok: false, req_id: null, error: EXEC_ERRORS.revoked };
    const requestId = `req-${randomBytes(8).toString("hex")}`;
    const argv = Array.isArray(input.argv)
      ? input.argv.map((item) => String(item))
      : [];
    const purpose =
      typeof input.purpose === "string" && input.purpose.trim().length > 0
        ? input.purpose.trim().slice(0, 200)
        : `Run ${argv[0] ?? "command"}`.slice(0, 200);
    const rawRequest: Record<string, unknown> = {
      session_id: conn.sessionId,
      request_id: requestId,
      command: argv.join(" "),
      argv,
      cwd: input.cwd,
      purpose,
    };
    if (input.envDiff !== undefined) rawRequest.env_diff = input.envDiff;
    if (input.timeoutSecs !== undefined)
      rawRequest.timeout_secs = input.timeoutSecs;
    if (input.outputCap !== undefined) rawRequest.output_cap = input.outputCap;
    const valid = validateExecRequest(rawRequest);
    if (!valid.ok) return { ok: false, req_id: requestId, error: valid.error };
    const request = valid.request;
    let grant: HostGrant;
    try {
      grant = this.findGrantForCwd(baseId, request.cwd, input.grantId);
    } catch (error) {
      return {
        ok: false,
        req_id: requestId,
        error: errorMessage(error, FIXED_DENIED),
      };
    }
    if (record.policy !== "full") {
      return { ok: false, req_id: requestId, error: EXEC_ERRORS.policy };
    }
    const requestHash = hashExecRequest(conn.sessionId, request);
    try {
      conn.inFlight.acquire(requestId);
    } catch {
      return {
        ok: false,
        req_id: requestId,
        error: "This Base has too many requests in flight.",
      };
    }
    const outputCap = request.output_cap ?? 1024 * 1024;
    return new Promise<HostExecResult>((resolve) => {
      const finish = (result: HostExecResult) => {
        const pending = conn.pendingExec.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.abortCleanup?.();
        conn.pendingExec.delete(requestId);
        conn.inFlight.release(requestId);
        resolve(result);
      };
      const timeoutMs = (request.timeout_secs ?? 120) * 1000 + 30_000;
      const timer = setTimeout(() => {
        try {
          conn.channel.sendControl({ type: "job_cancel", req_id: requestId });
        } catch {
          // Connection closed.
        }
        finish({
          ok: false,
          req_id: requestId,
          error: "The command timed out.",
        });
      }, timeoutMs);
      timer.unref?.();
      const pending: PendingExec = {
        reqId: requestId,
        request,
        requestHash,
        stage: "await_pending",
        resolve: finish,
        stdout: "",
        stderr: "",
        timer,
        outputCap,
      };
      const signal = options.signal;
      if (signal) {
        const onAbort = () => {
          try {
            if (!conn.closed && conn.established) {
              conn.channel.sendControl({
                type: "job_cancel",
                req_id: requestId,
              });
            }
          } catch {
            // Connection closed.
          }
          const current = conn.pendingExec.get(requestId);
          if (current && current.stage === "await_pending") {
            finish({
              ok: false,
              req_id: requestId,
              error: "The command was cancelled.",
            });
          }
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
          pending.abortCleanup = () =>
            signal.removeEventListener("abort", onAbort);
        }
      }
      conn.pendingExec.set(requestId, pending);
      const frame = {
        type: "exec_request" as const,
        req_id: requestId,
        grant_id: grant.grant_id,
        argv: request.argv ?? execArgv(request),
        cwd: request.cwd,
        purpose: request.purpose,
        ...(request.env_diff !== undefined
          ? { env_diff: request.env_diff }
          : {}),
        ...(request.timeout_secs !== undefined
          ? { timeout_secs: request.timeout_secs }
          : {}),
        ...(request.output_cap !== undefined
          ? { output_cap: request.output_cap }
          : {}),
        ...(request.stdin_sha256 !== undefined
          ? { stdin_sha256: request.stdin_sha256 }
          : {}),
      };
      this.audit(
        baseId,
        "exec_request",
        requestHash,
        "allowed",
        `exec requested (${record.policy})`,
      );
      try {
        conn.channel.sendControl(frame);
      } catch {
        finish({
          ok: false,
          req_id: requestId,
          error: EXEC_ERRORS.notConnected,
        });
        return;
      }
      // Approve once the worker asks (exec_pending); see handleExecPending.
      pending.hostOptions = options;
      pending.recordName = record.name;
      pending.askLocal = input.askLocal === true;
    });
  }

  private handleExecPending(conn: HostConnection, frame: ControlFrame): void {
    const reqId = typeof frame.req_id === "string" ? frame.req_id : "";
    const pending = conn.pendingExec.get(reqId);
    if (!pending) {
      // A stale pending frame after cancel/stop: tell the worker to drop it.
      try {
        conn.channel.sendControl({
          type: "exec_denied",
          req_id: reqId,
          reason: "cancelled",
        });
      } catch {
        // Connection closed.
      }
      return;
    }
    if (frame.request_hash !== pending.requestHash) {
      this.audit(
        conn.baseId,
        "exec_pending",
        pending.requestHash,
        "denied",
        "request hash mismatch",
      );
      pending.resolve({
        ok: false,
        req_id: reqId,
        error: EXEC_ERRORS.approvalWrongCommand,
      });
      return;
    }
    if (pending.stage !== "await_pending") return;
    const record = this.records.get(conn.baseId);
    const card = buildApprovalCard({
      request: pending.request,
      baseName: pending.recordName ?? record?.name ?? "Base",
      policy: "full",
    });
    const hostOptions = pending.hostOptions ?? {};
    const decision = (async () => {
      let approved = false;
      try {
        if (hostOptions.approve) {
          approved =
            (await hostOptions.approve(card, {
              request_id: reqId,
              request_hash: pending.requestHash,
            })) === true;
        }
      } catch {
        approved = false;
      }
      if (conn.closed || !conn.pendingExec.has(reqId)) return;
      if (!approved) {
        this.audit(
          conn.baseId,
          "exec_approval",
          pending.requestHash,
          "denied",
          "denied on host",
        );
        try {
          conn.channel.sendControl({
            type: "exec_denied",
            req_id: reqId,
            reason: "host_denied",
          });
        } catch {
          // Connection closed.
        }
        pending.resolve({
          ok: false,
          req_id: reqId,
          error: "Approval was denied.",
          denied: true,
        });
        return;
      }
      const token = randomBytes(32).toString("base64url");
      pending.stage = "await_output";
      this.audit(
        conn.baseId,
        "exec_approval",
        pending.requestHash,
        "allowed",
        "approved on host",
      );
      try {
        conn.channel.sendControl({
          type: "exec_approval",
          req_id: reqId,
          request_hash: pending.requestHash,
          approval_token: token,
          approved_at: this.now(),
          ask_local: pending.askLocal === true,
        });
      } catch {
        pending.resolve({
          ok: false,
          req_id: reqId,
          error: EXEC_ERRORS.notConnected,
        });
      }
    })();
    void decision;
  }

  private handleExecOutput(conn: HostConnection, frame: ControlFrame): void {
    const reqId = typeof frame.req_id === "string" ? frame.req_id : "";
    const pending = conn.pendingExec.get(reqId);
    if (!pending) return;
    const stream = frame.stream;
    const data = typeof frame.data === "string" ? frame.data : "";
    if (data.length > 0) {
      if (stream === "stderr") {
        if (pending.stderr.length < pending.outputCap) {
          pending.stderr += data.slice(
            0,
            Math.max(0, pending.outputCap - pending.stderr.length),
          );
        }
      } else {
        if (pending.stdout.length < pending.outputCap) {
          pending.stdout += data.slice(
            0,
            Math.max(0, pending.outputCap - pending.stdout.length),
          );
        }
      }
    }
    if (frame.done === true) {
      const result: HostExecResult = {
        ok: true,
        req_id: reqId,
        exit_code:
          typeof frame.exit_code === "number"
            ? Math.trunc(frame.exit_code)
            : -1,
        stdout: pending.stdout,
        stderr: pending.stderr,
        timed_out: frame.timed_out === true,
        cancelled: frame.cancelled === true,
        truncated: frame.truncated === true,
        duration_ms:
          typeof frame.duration_ms === "number"
            ? Math.trunc(frame.duration_ms)
            : 0,
      };
      this.audit(
        conn.baseId,
        "exec_done",
        pending.requestHash,
        "allowed",
        `exec finished exit ${result.exit_code}${result.cancelled ? " (cancelled)" : ""}`,
      );
      pending.resolve(result);
    }
  }

  private handleExecDenied(conn: HostConnection, frame: ControlFrame): void {
    const reqId = typeof frame.req_id === "string" ? frame.req_id : "";
    const pending = conn.pendingExec.get(reqId);
    if (!pending) return;
    const error = fixedExecDenied(frame.reason);
    this.audit(
      conn.baseId,
      "exec_denied",
      pending.requestHash,
      "denied",
      `refused: ${String(frame.reason).slice(0, 32)}`,
    );
    pending.resolve({ ok: false, req_id: reqId, error, denied: true });
  }

  cancelJob(baseId: string, reqId: string): void {
    const conn = this.connections.get(baseId);
    if (!conn || conn.closed || !conn.established) return;
    try {
      conn.channel.sendControl({ type: "job_cancel", req_id: reqId });
    } catch {
      // Connection closed.
    }
  }
}
