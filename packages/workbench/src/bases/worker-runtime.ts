/**
 * Worker runtime (B1/B2): outbound-only Base worker client.
 *
 * Connects to the host with pinned TLS 1.3 for pairing, stores the per-Base
 * client certificate and key under MARS_WORKER_HOME (0700 dirs, 0600 files,
 * symlink refusal), then reconnects with mutual TLS and a fresh sealed session.
 * The worker enforces policy, folder confinement, approvals and local consent
 * itself; it opens no inbound listening port.
 */
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import { statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { TLSSocket } from "node:tls";
import {
  approve,
  type BaseSessionState,
  buildApprovalCard,
  createBaseSession,
  disconnect,
  EXEC_ERRORS,
  type ExecRequest,
  type ExecRunner,
  executeApproved,
  hashExecRequest,
  LOCAL_USER,
  requestApproval,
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
  type ReceivedChunk,
  sha256Hex,
  splitFileChunks,
  TransferBudget,
} from "./framing";
import {
  type DesktopIdentity,
  generateAgreementKeyPair,
  generateDesktopIdentity,
  grantFolder,
  PAIRING_ERROR_MESSAGES,
  type PairingErrorCode,
  type ParsedJoinLine,
  parseJoinKey,
  verifyHostPin,
  verifyPairAccept,
} from "./pairing";
import { createProcessRunner } from "./process-runner";
import {
  createHello,
  deriveHelloSessionKey,
  verifyHello,
} from "./session-hello";
import {
  appendAuditJsonl,
  ensureSecureDirectory,
  readSecureFile,
  readSecureJsonIfExists,
  removeSecureFile,
  StateStoreError,
  safeAuditDetail,
  secureJoin,
  type WorkerAuditRecord,
  writeSecureFile,
  writeSecureJson,
} from "./state-store";
import {
  BaseTransportError,
  certificatePublicKey,
  connectMutualTls,
  connectPinnedTls,
  fetchHostCertificate,
  TRANSPORT_ERROR_MESSAGES,
} from "./transport";
import {
  BASE_POLICY_LIST,
  type BasePolicy,
  type GrantedFolder,
  type PairedBaseRecord,
} from "./types";
import {
  BaseWorkspace,
  checkConfinedPath,
  MAX_FILE_BYTES,
  type WorkerErrorCode,
} from "./workspace";

export const WORKER_VERSION = "0.1.0";
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_MISSED_LIMIT = 3;
export const PAIR_FRAME_TIMEOUT_MS = 20_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_WORKER_AUDIT_MEMORY = 1_000;
const CLIENT_CERT_PREFIX = "mars-base-client:";
const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface WorkerPrompter {
  /** Ask one question. Returns the trimmed answer line, or null on EOF/stop. */
  ask(question: string): Promise<string | null>;
  /** Release any pending prompt (local stop wins). */
  close?: () => void;
}

export interface WorkerRuntimeOptions {
  /** Full `mars worker start <join key> --host <host:port> --pin <pin>` line. */
  joinLine: string;
  name?: string;
  cwd?: string;
  workerHome?: string;
  prompter?: WorkerPrompter;
  runner?: ExecRunner;
  /** Test override; otherwise root/Administrator detection runs. */
  elevated?: boolean;
  askLocal?: boolean;
  now?: () => number;
  onStatus?: (line: string) => void;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

export type WorkerExitReason = "stopped" | "revoked" | "stopped_by_host";

export interface WorkerExitInfo {
  reason: WorkerExitReason;
  base_id: string | null;
}

export class WorkerRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkerRuntimeError";
  }
}

export interface WorkerGrant {
  grant_id: string;
  path: string;
  mode: "ro" | "rw";
  granted_at: string;
}

export interface WorkerConfig {
  version: 1;
  base_id: string;
  name: string;
  host: string;
  port: number;
  host_public_key: string;
  pin: string;
  policy: BasePolicy;
  local_consent: boolean;
  ask_local: boolean;
  grants: WorkerGrant[];
  paired_at: string;
}

interface PendingWorkerExec {
  request: ExecRequest;
  hash: string;
  created_at: number;
}

interface PendingWorkerWrite {
  req_id: string;
  grant: WorkerGrant;
  rel_path: string;
  mode: "create" | "replace" | "patch";
  size: number;
  expectedSha256?: string;
  receiver: ChunkReceiver;
}

interface RunningJob {
  promise: Promise<void>;
  controller: AbortController;
}

interface WorkerConnection {
  socket: TLSSocket;
  channel: FrameChannel;
  sessionId: string;
  config: WorkerConfig;
  grants: Map<string, WorkerGrant>;
  workspace: BaseWorkspace;
  state: BaseSessionState;
  established: boolean;
  mode: "handshake" | "session" | "closed";
  inbox: FrameInbox;
  lastInboundAt: number;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  staleTimer?: ReturnType<typeof setInterval>;
  pendingExecs: Map<string, PendingWorkerExec>;
  approving: Map<string, AbortController>;
  pendingWrites: Map<string, PendingWorkerWrite>;
  runningJobs: Map<string, RunningJob>;
  inFlight: InFlightTracker;
  budget: TransferBudget;
  stopReason: "connection_lost" | "stopped" | "revoked" | "stop_all" | null;
  endedPromise: Promise<void>;
  resolveEnded: () => void;
  endedResolved: boolean;
}

interface PairingSocket {
  socket: TLSSocket;
  inbox: FrameInbox;
  close: () => void;
}

class FrameInbox {
  private readonly frames: ControlFrame[] = [];
  private readonly waiters: Array<(frame: ControlFrame | null) => void> = [];
  private closed = false;

  push(frame: ControlFrame): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame);
    else this.frames.push(frame);
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.(null);
    }
  }

  takeBuffered(): ControlFrame[] {
    return this.frames.splice(0, this.frames.length);
  }

  next(timeoutMs: number, timeoutMessage: string): Promise<ControlFrame> {
    const buffered = this.frames.shift();
    if (buffered) return Promise.resolve(buffered);
    if (this.closed) {
      return Promise.reject(
        new WorkerRuntimeError(
          "connection_closed",
          "The desktop connection closed.",
        ),
      );
    }
    return new Promise<ControlFrame>((resolvePromise, rejectPromise) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        rejectPromise(new WorkerRuntimeError("timeout", timeoutMessage));
      }, timeoutMs);
      timer.unref?.();
      const waiter = (frame: ControlFrame | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (frame === null) {
          rejectPromise(
            new WorkerRuntimeError(
              "connection_closed",
              "The desktop connection closed.",
            ),
          );
        } else {
          resolvePromise(frame);
        }
      };
      this.waiters.push(waiter);
    });
  }
}

/** Default terminal prompter: prints the question, reads one line from stdin. */
export function createStdinPrompter(): WorkerPrompter {
  const lines: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let ended = false;
  let closed = false;
  let rl: import("node:readline").Interface | null = null;
  const deliver = (line: string | null): void => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else if (line !== null) lines.push(line);
  };
  const start = (): void => {
    if (rl !== null) return;
    // Lazy import keeps tests that inject a prompter free of stdin handles.
    const readline = require("node:readline") as typeof import("node:readline");
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line: string) => {
      if (closed) return;
      deliver(line);
    });
    rl.on("close", () => {
      ended = true;
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter?.(null);
      }
    });
  };
  return {
    ask(question: string): Promise<string | null> {
      if (closed) return Promise.resolve(null);
      start();
      process.stdout.write(question.endsWith(" ") ? question : `${question}\n`);
      if (lines.length > 0) {
        const line = lines.shift();
        return Promise.resolve((line ?? "").trim());
      }
      if (ended) return Promise.resolve(null);
      return new Promise<string | null>((resolvePromise) => {
        waiters.push((line) => {
          resolvePromise(line === null ? null : line.trim());
        });
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter?.(null);
      }
      try {
        rl?.close();
      } catch {
        // Already closed.
      }
    },
  };
}

function detectElevated(): boolean {
  if (process.platform === "win32") {
    try {
      // `net session` succeeds only in an elevated Administrator context.
      const { spawnSync } =
        require("node:child_process") as typeof import("node:child_process");
      const result = spawnSync("net", ["session"], {
        stdio: "ignore",
        timeout: 2_000,
        windowsHide: true,
      });
      return result.status === 0;
    } catch {
      return false;
    }
  }
  try {
    const getuid = process.getuid;
    return typeof getuid === "function" && getuid.call(process) === 0;
  } catch {
    return false;
  }
}

function normalizeWorkerName(raw: string | undefined): string {
  const fallback =
    hostname()
      .replace(/[^A-Za-z0-9 ._-]/g, "-")
      .slice(0, 48) || "this-computer";
  const value = (raw ?? fallback).trim();
  if (!/^[A-Za-z0-9 ._-]{1,48}$/.test(value)) {
    throw new WorkerRuntimeError(
      "invalid_args",
      "The worker name must be 1-48 letters, digits, spaces, dots, underscores or hyphens.",
    );
  }
  return value;
}

function normalizeCwd(raw: string | undefined): string {
  const value = resolve(raw ?? process.cwd());
  if (!isAbsolute(value)) {
    throw new WorkerRuntimeError(
      "invalid_args",
      "The working folder must be an absolute path.",
    );
  }
  try {
    if (!statSync(value).isDirectory()) throw new Error("not dir");
  } catch {
    throw new WorkerRuntimeError(
      "invalid_args",
      "The working folder does not exist.",
    );
  }
  return value;
}

function parseConfig(value: unknown): WorkerConfig | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== 1 ||
    typeof raw.base_id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.host !== "string" ||
    typeof raw.port !== "number" ||
    !Number.isInteger(raw.port) ||
    raw.port < 1 ||
    raw.port > 65535 ||
    typeof raw.host_public_key !== "string" ||
    typeof raw.pin !== "string" ||
    typeof raw.policy !== "string" ||
    !(BASE_POLICY_LIST as readonly string[]).includes(raw.policy) ||
    typeof raw.local_consent !== "boolean" ||
    typeof raw.ask_local !== "boolean" ||
    !Array.isArray(raw.grants) ||
    typeof raw.paired_at !== "string"
  ) {
    return null;
  }
  const grants: WorkerGrant[] = [];
  for (const item of raw.grants) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const grant = item as Record<string, unknown>;
    if (
      typeof grant.grant_id !== "string" ||
      !/^[A-Za-z0-9_.:-]{1,64}$/.test(grant.grant_id) ||
      typeof grant.path !== "string" ||
      (grant.mode !== "ro" && grant.mode !== "rw") ||
      typeof grant.granted_at !== "string"
    ) {
      return null;
    }
    grants.push({
      grant_id: grant.grant_id,
      path: grant.path,
      mode: grant.mode,
      granted_at: grant.granted_at,
    });
  }
  return {
    version: 1,
    base_id: raw.base_id,
    name: raw.name,
    host: raw.host,
    port: raw.port,
    host_public_key: raw.host_public_key,
    pin: raw.pin,
    policy: raw.policy as BasePolicy,
    local_consent: raw.local_consent,
    ask_local: raw.ask_local,
    grants,
    paired_at: raw.paired_at,
  };
}

function foldersFromGrants(grants: readonly WorkerGrant[]): GrantedFolder[] {
  return grants.map((grant) => ({
    path: grant.path,
    mode: grant.mode,
    granted_at: grant.granted_at,
  }));
}

function localRecordFromConfig(
  config: WorkerConfig,
  workerPublicKey: string,
): PairedBaseRecord {
  return {
    base_id: config.base_id,
    name: config.name,
    host_public_key: config.host_public_key,
    desktop_public_key: workerPublicKey,
    safety_phrase: "",
    policy: config.policy,
    folders: foldersFromGrants(config.grants),
    paired_at: config.paired_at,
    last_seen: config.paired_at,
    revoked_at: null,
    version: 1,
  };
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
  return !value.split(/[\\/]/).some((part) => part === "..");
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code))
      return code;
  }
  return "invalidInput";
}

function pairingMessage(code: string): string {
  if (Object.hasOwn(PAIRING_ERROR_MESSAGES, code)) {
    return PAIRING_ERROR_MESSAGES[code as PairingErrorCode];
  }
  return "Pairing failed.";
}

function transportMessage(code: string): string {
  if (Object.hasOwn(TRANSPORT_ERROR_MESSAGES, code)) {
    return TRANSPORT_ERROR_MESSAGES[
      code as keyof typeof TRANSPORT_ERROR_MESSAGES
    ];
  }
  return "The desktop connection failed.";
}

function certMatchesKey(
  certPem: string,
  keyPem: string,
  baseId: string,
  nowMs: number,
): boolean {
  try {
    const cert = new X509Certificate(certPem);
    const cn = cert.subject
      .split("\n")
      .find((line) => line.trim().startsWith("CN="))
      ?.trim()
      .slice(3);
    if (cn !== `${CLIENT_CERT_PREFIX}${baseId}`) return false;
    if (Date.parse(cert.validTo) <= nowMs) return false;
    const certSpki = Buffer.from(
      cert.publicKey.export({ type: "spki", format: "der" }) as Buffer,
    ).toString("base64url");
    const key = createPublicKey(createPrivateKey(keyPem));
    const keySpki = Buffer.from(
      key.export({ type: "spki", format: "der" }) as Buffer,
    ).toString("base64url");
    return certSpki === keySpki;
  } catch {
    return false;
  }
}

/**
 * Worker runtime client. `start()` resolves when the worker is stopped locally,
 * revoked on the host, or stopped by host `stop_all`; it rejects on pairing,
 * policy (elevated full), or fatal identity errors.
 */
export class WorkerRuntime {
  private readonly now: () => number;
  private readonly workerHome: string;
  private readonly keysDir: string;
  private readonly configPath: string;
  private readonly identityPath: string;
  private readonly auditPath: string;
  private readonly runtimePath: string;
  private readonly prompter: WorkerPrompter;
  private readonly runner: ExecRunner;
  private readonly elevated: boolean;
  private readonly askLocalOption: boolean | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly statusSink: (line: string) => void;
  private readonly auditMemory: WorkerAuditRecord[] = [];
  private readonly parsed: ParsedJoinLine;
  private readonly name: string;
  private readonly defaultCwd: string;
  private config: WorkerConfig | null = null;
  private identity: DesktopIdentity | null = null;
  private clientCertPem = "";
  private clientKeyPem = "";
  private connection: WorkerConnection | null = null;
  private pairingSocket: PairingSocket | null = null;
  private stopping = false;
  private exitReason: WorkerExitReason | null = null;
  private printedNoIsolation = false;
  private startCalled = false;
  private finishedResolve: (() => void) | null = null;
  private readonly finishedPromise: Promise<void>;
  private runtimeToken = "";

  constructor(options: WorkerRuntimeOptions) {
    this.now = options.now ?? (() => Date.now());
    this.workerHome =
      options.workerHome ??
      process.env.MARS_WORKER_HOME ??
      join(homedir(), ".mars", "worker");
    this.keysDir = secureJoin(this.workerHome, "keys");
    this.configPath = secureJoin(this.workerHome, "config.json");
    this.identityPath = secureJoin(this.keysDir, "worker-identity.json");
    this.auditPath = secureJoin(this.workerHome, "audit.jsonl");
    this.runtimePath = secureJoin(this.workerHome, "runtime.json");
    this.prompter = options.prompter ?? createStdinPrompter();
    this.runner = options.runner ?? createProcessRunner();
    this.elevated = options.elevated ?? detectElevated();
    this.askLocalOption = options.askLocal;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.baseReconnectDelayMs = options.reconnectDelayMs ?? 400;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 5_000;
    this.statusSink = options.onStatus ?? (() => {});
    this.parsed = parseJoinKey(options.joinLine);
    this.name = normalizeWorkerName(options.name);
    this.defaultCwd = normalizeCwd(options.cwd);
    this.finishedPromise = new Promise<void>((resolvePromise) => {
      this.finishedResolve = resolvePromise;
    });
  }

  get baseId(): string | null {
    return this.config?.base_id ?? null;
  }

  get home(): string {
    return this.workerHome;
  }

  private status(line: string): void {
    try {
      this.statusSink(line);
    } catch {
      // Output sinks must not break the runtime.
    }
  }

  private audit(
    baseId: string | null,
    action: string,
    detail: string,
    outcome: "allowed" | "denied",
    requestHash: string | null = null,
  ): WorkerAuditRecord {
    const record: WorkerAuditRecord = {
      at: new Date(this.now()).toISOString(),
      base_id: baseId,
      action: action.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 48),
      request_hash: requestHash,
      decision: outcome,
      detail: safeAuditDetail(detail),
    };
    this.auditMemory.push(record);
    while (this.auditMemory.length > MAX_WORKER_AUDIT_MEMORY)
      this.auditMemory.shift();
    try {
      appendAuditJsonl(this.auditPath, record);
    } catch {
      // Audit storage failures never cause secrets to be printed or dropped.
    }
    return record;
  }

  private persistConfig(config: WorkerConfig): void {
    ensureSecureDirectory(this.keysDir);
    writeSecureJson(this.configPath, config);
    this.config = config;
  }

  private clientCertPath(baseId: string): string {
    return secureJoin(this.keysDir, `${baseId}.cert`);
  }

  private clientKeyPath(baseId: string): string {
    return secureJoin(this.keysDir, `${baseId}.key`);
  }

  private writeRuntimeFile(): void {
    ensureSecureDirectory(this.workerHome);
    this.runtimeToken = randomBytes(16).toString("hex");
    writeSecureJson(this.runtimePath, {
      version: 1,
      pid: process.pid,
      token: this.runtimeToken,
      started_at: new Date(this.now()).toISOString(),
    });
  }

  private removeRuntimeFile(): void {
    try {
      const raw = readSecureJsonIfExists(this.runtimePath);
      if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        (raw as { token?: unknown }).token === this.runtimeToken
      ) {
        removeSecureFile(this.runtimePath);
      }
    } catch {
      // Best effort on shutdown.
    }
  }

  private isElevated(): boolean {
    return this.elevated;
  }

  private refuseElevatedFull(policy: string, baseId: string | null): void {
    if (policy !== "full" || !this.isElevated()) return;
    if (baseId) {
      this.audit(
        baseId,
        "session",
        "refused: full policy while elevated",
        "denied",
      );
    }
    this.status(
      "Refusing full policy: the worker is running as root or Administrator.",
    );
    throw new WorkerRuntimeError(
      "elevated_full_refused",
      "The full policy is not allowed when the worker runs as root or Administrator.",
    );
  }

  private effectiveAskLocal(): boolean {
    if (this.askLocalOption !== undefined) return this.askLocalOption;
    if (this.config?.ask_local === true) return true;
    return process.env.MARS_WORKER_ASK_LOCAL === "1";
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<WorkerExitInfo> {
    this.startCalled = true;
    try {
      ensureSecureDirectory(this.workerHome);
      ensureSecureDirectory(this.keysDir);
      this.writeRuntimeFile();
      await this.establishPairingOrResume();
      await this.sessionLoop();
      return {
        reason: this.exitReason ?? "stopped",
        base_id: this.config?.base_id ?? null,
      };
    } finally {
      this.stopping = true;
      this.prompter.close?.();
      const conn = this.connection;
      if (conn) this.cancelAllWork(conn);
      this.removeRuntimeFile();
      this.finishedResolve?.();
    }
  }

  /** Stop locally at once: cancel jobs, clear approvals, close, audit. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.exitReason === null) this.exitReason = "stopped";
    this.prompter.close?.();
    const pairing = this.pairingSocket;
    if (pairing) pairing.close();
    const conn = this.connection;
    if (conn) {
      conn.stopReason = "stopped";
      this.cancelAllWork(conn);
      this.audit(conn.config.base_id, "stop", "stopped locally", "allowed");
      this.closeConn(conn);
    }
    if (this.startCalled) {
      await Promise.race([
        this.finishedPromise,
        new Promise<void>((resolvePromise) =>
          setTimeout(resolvePromise, 8_000),
        ),
      ]);
    }
  }

  private async establishPairingOrResume(): Promise<void> {
    const existingRaw = readSecureJsonIfExists(this.configPath);
    if (existingRaw !== null) {
      const existing = parseConfig(existingRaw);
      if (!existing) throw new StateStoreError("invalid_state");
      const sameTarget =
        existing.host === this.parsed.host &&
        existing.port === this.parsed.port &&
        existing.pin === this.parsed.pin &&
        verifyHostPin(existing.host_public_key, this.parsed.pin);
      if (!sameTarget) {
        throw new WorkerRuntimeError(
          "host_key_changed",
          "This computer is already paired with a different desktop. Revoke or remove the worker state first.",
        );
      }
      this.resumeFromState(existing);
      return;
    }
    await this.pairNew();
  }

  private resumeFromState(config: WorkerConfig): void {
    this.refuseElevatedFull(config.policy, config.base_id);
    const identityRaw = readSecureJsonIfExists(this.identityPath);
    if (
      !identityRaw ||
      typeof identityRaw !== "object" ||
      Array.isArray(identityRaw) ||
      typeof (identityRaw as { publicKey?: unknown }).publicKey !== "string" ||
      typeof (identityRaw as { privateKey?: unknown }).privateKey !== "string"
    ) {
      throw new WorkerRuntimeError(
        "invalid_state",
        "The worker state is incomplete. Pair this Base again with a new join line.",
      );
    }
    const identity: DesktopIdentity = {
      publicKey: (identityRaw as { publicKey: string }).publicKey,
      privateKey: (identityRaw as { privateKey: string }).privateKey,
    };
    let certPem: string;
    let keyPem: string;
    try {
      certPem = readSecureFile(this.clientCertPath(config.base_id));
      keyPem = readSecureFile(this.clientKeyPath(config.base_id));
    } catch {
      throw new WorkerRuntimeError(
        "invalid_state",
        "The worker state is incomplete. Pair this Base again with a new join line.",
      );
    }
    if (!certMatchesKey(certPem, keyPem, config.base_id, this.now())) {
      throw new WorkerRuntimeError(
        "invalid_state",
        "The worker state is incomplete. Pair this Base again with a new join line.",
      );
    }
    this.identity = identity;
    this.clientCertPem = certPem;
    this.clientKeyPem = keyPem;
    this.config = config;
    this.parsed.key = "";
    this.status(`Resuming paired Base ${config.name} (${config.base_id}).`);
  }

  // -------------------------------------------------------------------------
  // Pairing over pinned TLS 1.3
  // -------------------------------------------------------------------------

  private async pairNew(): Promise<void> {
    let tls: Awaited<ReturnType<typeof connectPinnedTls>>;
    try {
      tls = await connectPinnedTls({
        host: this.parsed.host,
        port: this.parsed.port,
        pin: this.parsed.pin,
      });
    } catch (error) {
      if (error instanceof BaseTransportError) {
        throw new WorkerRuntimeError(error.code, error.message);
      }
      throw new WorkerRuntimeError(
        "handshake_failed",
        transportMessage("handshake_failed"),
      );
    }
    if (this.stopping) {
      tls.socket.destroy();
      throw new WorkerRuntimeError("stopped", "The worker was stopped.");
    }
    const hostPublicKey = tls.hostPublicKey;
    if (hostPublicKey !== certificatePublicKey(tls.hostCertPem)) {
      tls.socket.destroy();
      throw new WorkerRuntimeError(
        "host_pin_mismatch",
        PAIRING_ERROR_MESSAGES.host_pin_mismatch,
      );
    }
    const inbox = new FrameInbox();
    let channel: FrameChannel | null = null;
    const socket = tls.socket;
    const pairingSocket: PairingSocket = {
      socket,
      inbox,
      close: () => {
        inbox.close();
        try {
          channel?.close();
        } catch {
          // Already closed.
        }
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
      },
    };
    this.pairingSocket = pairingSocket;
    channel = new FrameChannel({
      stream: socket,
      role: "worker",
      onControl: (frame) => inbox.push(frame),
      onError: () => inbox.close(),
      onClose: () => inbox.close(),
    });
    socket.on("error", () => inbox.close());

    try {
      const identity = generateDesktopIdentity();
      const agreement = generateAgreementKeyPair();
      const pairRequest = {
        type: "pair_request" as const,
        join_key: this.parsed.key,
        worker_public_key: identity.publicKey,
        worker_agreement_public_key: agreement.publicKey,
        device_name: this.name,
        nonce: randomBytes(16).toString("base64url"),
        os: process.platform,
        arch: process.arch,
        worker_version: WORKER_VERSION,
        cwd: this.defaultCwd,
        base_name: this.name,
      };
      channel.sendControl(pairRequest);
      const acceptFrame = await inbox.next(
        PAIR_FRAME_TIMEOUT_MS,
        "The desktop did not answer pairing in time.",
      );
      if (acceptFrame.type === "error") {
        const code =
          typeof acceptFrame.code === "string"
            ? acceptFrame.code
            : "invalid_request";
        throw new WorkerRuntimeError(code, pairingMessage(code));
      }
      if (acceptFrame.type !== "pair_accept") {
        throw new WorkerRuntimeError(
          "invalid_request",
          PAIRING_ERROR_MESSAGES.invalid_request,
        );
      }
      const verified = verifyPairAccept({
        parsed: this.parsed,
        request: {
          worker_public_key: identity.publicKey,
          worker_agreement_public_key: agreement.publicKey,
        },
        workerAgreementPrivateKey: agreement.privateKey,
        accept: acceptFrame,
        hostPublicKey,
      });
      // The join key is no longer needed after the transcript check.
      this.parsed.key = "";
      if (!verified.ok) {
        throw new WorkerRuntimeError(verified.error, verified.message);
      }
      const baseId = verified.base_id;
      const clientCert = acceptFrame.client_cert;
      const clientKey = acceptFrame.client_key;
      if (
        typeof clientCert !== "string" ||
        typeof clientKey !== "string" ||
        !certMatchesKey(clientCert, clientKey, baseId, this.now())
      ) {
        throw new WorkerRuntimeError(
          "invalid_key",
          PAIRING_ERROR_MESSAGES.invalid_key,
        );
      }

      // Both sides compare the same phrase. Only explicit y/yes confirms.
      this.status(`Safety phrase: ${verified.safety_phrase}`);
      const confirmAnswer = await this.prompter.ask(
        "Does the desktop show this same phrase? Type y to confirm: ",
      );
      const confirmed =
        confirmAnswer !== null && /^(y|yes)$/i.test(confirmAnswer.trim());
      try {
        channel.sendControl({
          type: "safety_confirm",
          session_id: verified.session_id,
          ok: confirmed,
        });
      } catch {
        // The host closed the channel; fail below.
      }
      if (!confirmed) {
        this.audit(
          baseId,
          "safety_confirm",
          "refused: phrase not confirmed at Base",
          "denied",
        );
        throw new WorkerRuntimeError(
          "safety_phrase_mismatch",
          PAIRING_ERROR_MESSAGES.safety_phrase_mismatch,
        );
      }
      this.audit(
        baseId,
        "safety_confirm",
        "phrase confirmed at Base",
        "allowed",
      );

      const folderFrame = await inbox.next(
        PAIR_FRAME_TIMEOUT_MS,
        "The desktop did not ask for a folder in time.",
      );
      if (folderFrame.type === "error") {
        const code =
          typeof folderFrame.code === "string"
            ? folderFrame.code
            : "invalid_request";
        throw new WorkerRuntimeError(code, pairingMessage(code));
      }
      if (folderFrame.type !== "folder_request") {
        throw new WorkerRuntimeError(
          "invalid_request",
          PAIRING_ERROR_MESSAGES.invalid_request,
        );
      }
      const folderReqId = folderFrame.req_id as string;
      const candidatePath = folderFrame.candidate_path as string;
      const mode = folderFrame.mode === "ro" ? "ro" : "rw";
      const consent = await this.askFolderConsent(candidatePath, mode);
      let pendingGrant: WorkerGrant | null = null;
      if (consent.allowed) {
        const tempRecord: PairedBaseRecord = {
          base_id: baseId,
          name: verified.base_name,
          host_public_key: verified.host_public_key,
          desktop_public_key: identity.publicKey,
          safety_phrase: verified.safety_phrase,
          policy: "read_only",
          folders: [],
          paired_at: new Date(this.now()).toISOString(),
          last_seen: new Date(this.now()).toISOString(),
          revoked_at: null,
          version: 1,
        };
        try {
          grantFolder(
            tempRecord,
            candidatePath,
            mode,
            new Date(this.now()).toISOString(),
            consent.allowSensitive ? { allowSensitive: true } : {},
          );
          const granted = tempRecord.folders[0];
          if (!granted) throw new Error("no folder");
          pendingGrant = {
            grant_id: `g-${randomBytes(8).toString("hex")}`,
            path: granted.path,
            mode: granted.mode,
            granted_at: granted.granted_at,
          };
        } catch {
          pendingGrant = null;
        }
      }
      if (pendingGrant) {
        channel.sendControl({
          type: "grant_folder",
          req_id: folderReqId,
          allowed: true,
          path: pendingGrant.path,
          mode: pendingGrant.mode,
          grant_id: pendingGrant.grant_id,
        });
        this.audit(
          baseId,
          "grant_folder",
          `folder granted (${pendingGrant.mode})`,
          "allowed",
        );
      } else {
        channel.sendControl({
          type: "grant_folder",
          req_id: folderReqId,
          allowed: false,
        });
        this.audit(baseId, "grant_folder", "folder denied at Base", "denied");
      }

      const policyFrame = await inbox.next(
        PAIR_FRAME_TIMEOUT_MS,
        "The desktop did not send a policy in time.",
      );
      if (policyFrame.type === "error") {
        const code =
          typeof policyFrame.code === "string"
            ? policyFrame.code
            : "invalid_request";
        throw new WorkerRuntimeError(code, pairingMessage(code));
      }
      if (policyFrame.type !== "set_policy" || policyFrame.base_id !== baseId) {
        throw new WorkerRuntimeError(
          "invalid_policy",
          PAIRING_ERROR_MESSAGES.invalid_policy,
        );
      }
      const policyValue = policyFrame.policy;
      if (
        typeof policyValue !== "string" ||
        !(BASE_POLICY_LIST as readonly string[]).includes(policyValue)
      ) {
        channel.sendControl({
          type: "policy_ack",
          base_id: baseId,
          policy: policyValue as BasePolicy,
          ok: false,
          error: "invalid_policy",
        });
        throw new WorkerRuntimeError(
          "invalid_policy",
          PAIRING_ERROR_MESSAGES.invalid_policy,
        );
      }
      const policy = policyValue as BasePolicy;
      let localConsent = false;
      if (policy === "full") {
        if (this.isElevated()) {
          this.audit(
            baseId,
            "policy_ack",
            "refused: full policy while elevated",
            "denied",
          );
          channel.sendControl({
            type: "policy_ack",
            base_id: baseId,
            policy,
            ok: false,
            error: "elevated_full_refused",
          });
          this.status(
            "Refusing full policy: the worker is running as root or Administrator.",
          );
          throw new WorkerRuntimeError(
            "elevated_full_refused",
            "The full policy is not allowed when the worker runs as root or Administrator.",
          );
        }
        const localAnswer = await this.prompter.ask(
          "Full policy allows approved commands on this computer. Allow commands on this computer? Type y to allow: ",
        );
        localConsent =
          localAnswer !== null && /^(y|yes)$/i.test(localAnswer.trim());
        if (!localConsent) {
          this.audit(
            baseId,
            "policy_ack",
            "refused: local command consent denied",
            "denied",
          );
          channel.sendControl({
            type: "policy_ack",
            base_id: baseId,
            policy,
            ok: false,
            error: "local_consent_denied",
          });
          throw new WorkerRuntimeError(
            "local_consent_denied",
            "The local user did not allow commands on this Base.",
          );
        }
      }

      const nowIso = new Date(this.now()).toISOString();
      const config: WorkerConfig = {
        version: 1,
        base_id: baseId,
        name: verified.base_name,
        host: this.parsed.host,
        port: this.parsed.port,
        host_public_key: verified.host_public_key,
        pin: this.parsed.pin,
        policy,
        local_consent: localConsent,
        ask_local:
          this.askLocalOption ?? process.env.MARS_WORKER_ASK_LOCAL === "1",
        grants: pendingGrant ? [pendingGrant] : [],
        paired_at: nowIso,
      };
      // Persist durable state before acknowledging the policy, so an ack means
      // the worker can resume. The join key is never written anywhere.
      writeSecureJson(this.identityPath, {
        version: 1,
        publicKey: identity.publicKey,
        privateKey: identity.privateKey,
      });
      writeSecureFile(this.clientCertPath(baseId), clientCert);
      writeSecureFile(this.clientKeyPath(baseId), clientKey);
      this.persistConfig(config);
      this.identity = identity;
      this.clientCertPem = clientCert;
      this.clientKeyPem = clientKey;
      try {
        channel.sendControl({
          type: "policy_ack",
          base_id: baseId,
          policy,
          ok: true,
        });
      } catch {
        // The host may have closed; clean up the just-written pairing state.
        this.wipePairedState(baseId);
        throw new WorkerRuntimeError(
          "connection_closed",
          "The desktop connection closed during pairing.",
        );
      }
      this.audit(baseId, "pair", "paired and policy acknowledged", "allowed");
      this.status(
        `Paired as ${config.name} (${baseId}) with policy ${policy}.`,
      );
      if (policy === "full") this.printNoIsolationOnce();
      inbox.close();
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      await new Promise<void>((resolvePromise) =>
        setTimeout(resolvePromise, 30),
      );
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    } catch (error) {
      inbox.close();
      try {
        channel?.close();
      } catch {
        // Already closed.
      }
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      if (error instanceof WorkerRuntimeError) throw error;
      if (error instanceof BaseTransportError) {
        throw new WorkerRuntimeError(error.code, error.message);
      }
      throw new WorkerRuntimeError("pairing_failed", "Pairing failed.");
    } finally {
      if (this.pairingSocket === pairingSocket) this.pairingSocket = null;
    }
  }

  private printNoIsolationOnce(): void {
    if (this.printedNoIsolation) return;
    this.printedNoIsolation = true;
    this.status(
      "Sandbox: no OS isolation. Commands run with your user permissions.",
    );
  }

  private async askFolderConsent(
    path: string,
    mode: "ro" | "rw",
  ): Promise<{ allowed: boolean; allowSensitive: boolean }> {
    const home = resolve(homedir());
    const normalized = resolve(path);
    const sensitive = path === "/" || normalized === "/" || normalized === home;
    if (sensitive) {
      const answer = await this.prompter.ask(
        `Type the full path to allow access to ${path}: `,
      );
      const allowed = answer !== null && answer.trim() === path;
      return { allowed, allowSensitive: allowed && true };
    }
    const answer = await this.prompter.ask(
      `Allow access to ${path} (${mode})? Type y to allow: `,
    );
    return {
      allowed: answer !== null && /^(y|yes)$/i.test(answer.trim()),
      allowSensitive: false,
    };
  }

  private wipePairedState(baseId?: string): void {
    const id = baseId ?? this.config?.base_id;
    try {
      if (id) {
        removeSecureFile(this.clientCertPath(id));
        removeSecureFile(this.clientKeyPath(id));
      }
      removeSecureFile(this.configPath);
      removeSecureFile(this.identityPath);
    } catch {
      // Wiping state is best effort; the host already revoked the credential.
    }
    this.config = null;
    this.identity = null;
    this.clientCertPem = "";
    this.clientKeyPem = "";
  }

  // -------------------------------------------------------------------------
  // Session loop and reconnect
  // -------------------------------------------------------------------------

  private async sessionLoop(): Promise<void> {
    let delay = this.baseReconnectDelayMs;
    while (!this.stopping) {
      let result: "ended" | "fatal";
      try {
        result = await this.runSession();
      } catch (error) {
        if (this.stopping) break;
        if (
          error instanceof WorkerRuntimeError &&
          error.code === "host_key_changed"
        ) {
          this.audit(
            this.config?.base_id ?? null,
            "session",
            "refused: host key changed",
            "denied",
          );
          throw error;
        }
        if (
          error instanceof WorkerRuntimeError &&
          error.code === "bad_signature"
        ) {
          this.audit(
            this.config?.base_id ?? null,
            "session",
            "refused: bad session hello",
            "denied",
          );
          throw error;
        }
        if (
          error instanceof WorkerRuntimeError &&
          (error.code === "invalid_state" ||
            error.code === "elevated_full_refused")
        ) {
          throw error;
        }
        const code =
          error instanceof WorkerRuntimeError ? error.code : "session_failed";
        this.status(`Connection failed (${code}). Retrying...`);
        result = "ended";
      }
      if (this.stopping) break;
      if (result === "fatal") break;
      this.status("Disconnected. Reconnecting...");
      await this.sleep(delay);
      delay = Math.min(this.maxReconnectDelayMs, delay * 2);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolvePromise) => {
      const timer = setTimeout(resolvePromise, ms);
      timer.unref?.();
    });
  }

  private async runSession(): Promise<"ended" | "fatal"> {
    const config = this.config;
    const identity = this.identity;
    if (!config || !identity || !this.clientCertPem || !this.clientKeyPem) {
      throw new WorkerRuntimeError(
        "invalid_state",
        "The worker state is incomplete. Pair this Base again with a new join line.",
      );
    }
    this.refuseElevatedFull(config.policy, config.base_id);
    if (this.stopping) return "ended";
    let hostCertPem: string;
    try {
      hostCertPem = await fetchHostCertificate({
        host: config.host,
        port: config.port,
      });
    } catch (error) {
      throw new WorkerRuntimeError(
        error instanceof BaseTransportError ? error.code : "handshake_failed",
        error instanceof BaseTransportError
          ? error.message
          : transportMessage("handshake_failed"),
      );
    }
    if (this.stopping) return "ended";
    const presentedKey = certificatePublicKey(hostCertPem);
    if (presentedKey !== config.host_public_key) {
      throw new WorkerRuntimeError(
        "host_key_changed",
        PAIRING_ERROR_MESSAGES.host_key_changed,
      );
    }
    if (!verifyHostPin(config.host_public_key, config.pin)) {
      throw new WorkerRuntimeError(
        "host_pin_mismatch",
        PAIRING_ERROR_MESSAGES.host_pin_mismatch,
      );
    }
    let tls: Awaited<ReturnType<typeof connectMutualTls>>;
    try {
      tls = await connectMutualTls({
        host: config.host,
        port: config.port,
        hostCertPem,
        hostPublicKey: config.host_public_key,
        clientCertPem: this.clientCertPem,
        clientKeyPem: this.clientKeyPem,
      });
    } catch (error) {
      if (error instanceof BaseTransportError) {
        throw new WorkerRuntimeError(error.code, error.message);
      }
      throw new WorkerRuntimeError(
        "handshake_failed",
        transportMessage("handshake_failed"),
      );
    }
    if (this.stopping) {
      tls.socket.destroy();
      return "ended";
    }
    const socket = tls.socket;
    const inbox = new FrameInbox();
    const now = this.now();
    const record = localRecordFromConfig(config, identity.publicKey);
    const workspace = new BaseWorkspace({
      baseId: config.base_id,
      folders: foldersFromGrants(config.grants),
      policy: config.policy,
      now: () => new Date(this.now()).toISOString(),
    });
    const session = createBaseSession(record, now);
    if (!session.ok) {
      socket.destroy();
      throw new WorkerRuntimeError("revoked", session.error);
    }
    const state = session.state;
    if (config.policy === "full" && config.local_consent) {
      setLocalConsent(state, true, LOCAL_USER, now);
    }
    let resolveEnded: () => void = () => {};
    const endedPromise = new Promise<void>((resolvePromise) => {
      resolveEnded = resolvePromise;
    });
    const conn: WorkerConnection = {
      socket,
      channel: null as unknown as FrameChannel,
      sessionId: "",
      config,
      grants: new Map(
        config.grants.map((grant) => [grant.grant_id, { ...grant }]),
      ),
      workspace,
      state,
      established: false,
      mode: "handshake",
      inbox,
      lastInboundAt: now,
      pendingExecs: new Map(),
      approving: new Map(),
      pendingWrites: new Map(),
      runningJobs: new Map(),
      inFlight: new InFlightTracker(),
      budget: new TransferBudget(),
      stopReason: null,
      endedPromise,
      resolveEnded: () => {
        if (!conn.endedResolved) {
          conn.endedResolved = true;
          resolveEnded();
        }
      },
      endedResolved: false,
    };
    const channel = new FrameChannel({
      stream: socket,
      role: "worker",
      onControl: (frame) => {
        if (conn.mode === "handshake") {
          inbox.push(frame);
          return;
        }
        if (conn.mode !== "session") return;
        conn.lastInboundAt = this.now();
        void this.dispatchSessionFrame(conn, frame);
      },
      onChunk: (chunk) => {
        if (conn.mode !== "session") return;
        conn.lastInboundAt = this.now();
        this.handleChunk(conn, chunk);
      },
      onDrop: (reason) => {
        this.audit(
          conn.config.base_id,
          "frame_dropped",
          `dropped: ${reason}`,
          "denied",
        );
      },
      onError: () => {
        inbox.close();
        this.onConnectionEnded(conn);
      },
      onClose: () => {
        inbox.close();
        this.onConnectionEnded(conn);
      },
    });
    conn.channel = channel;
    socket.on("error", () => {
      this.onConnectionEnded(conn);
    });
    this.connection = conn;

    try {
      const hostHello = await inbox.next(
        HANDSHAKE_TIMEOUT_MS,
        "The desktop did not start the session in time.",
      );
      if (hostHello.type === "error") {
        throw new WorkerRuntimeError(
          "session_failed",
          "The desktop refused the session.",
        );
      }
      if (hostHello.type !== "hello") {
        throw new WorkerRuntimeError(
          "bad_signature",
          "The session hello is not valid.",
        );
      }
      const helloOk = verifyHello({
        frame: hostHello as unknown as Record<string, unknown>,
        role: "host",
        expectedBaseId: config.base_id,
        expectedIdentityPublicKey: config.host_public_key,
      });
      if (!helloOk) {
        throw new WorkerRuntimeError(
          "bad_signature",
          "The session hello is not valid.",
        );
      }
      const sessionId = hostHello.session_id as string;
      const ephemeral = generateAgreementKeyPair();
      const reply = createHello({
        role: "worker",
        baseId: config.base_id,
        sessionId,
        identityPrivateKey: identity.privateKey,
        agreementPublicKey: ephemeral.publicKey,
      });
      channel.sendControl({
        type: "hello",
        ...reply,
        proto_version: 1,
        os: process.platform,
        arch: process.arch,
        worker_version: WORKER_VERSION,
      });
      const sessionKey = deriveHelloSessionKey({
        localAgreementPrivateKey: ephemeral.privateKey,
        peerAgreementPublicKey: hostHello.agreement_public_key as string,
        sessionId,
        baseId: config.base_id,
      });
      channel.enableSession(sessionId, sessionKey);
      conn.sessionId = sessionId;
      conn.established = true;
      conn.mode = "session";
      state.session_id = sessionId;
      state.policy = config.policy;
      state.folders = foldersFromGrants(config.grants);
      conn.state.session_id = sessionId;
      this.status("Connected to the desktop.");
      if (config.policy === "full") this.printNoIsolationOnce();
      this.audit(
        config.base_id,
        "session_hello",
        "session established",
        "allowed",
      );
      this.startConnectionTimers(conn);
      try {
        channel.sendControl({
          type: "heartbeat",
          ts: this.now(),
          role: "worker",
        });
      } catch {
        // Close handler will run.
      }
      for (const buffered of inbox.takeBuffered()) {
        void this.dispatchSessionFrame(conn, buffered);
      }
      await endedPromise;
    } finally {
      this.onConnectionEnded(conn);
      if (this.connection === conn) this.connection = null;
      const jobs = [...conn.runningJobs.values()].map((job) => job.promise);
      this.cancelAllWork(conn);
      await Promise.allSettled(jobs);
      if (conn.stopReason === "revoked") this.wipePairedState(config.base_id);
      if (conn.stopReason === "stop_all") {
        stopEverything(conn.state, this.now());
      }
    }
    if (
      conn.stopReason === "revoked" ||
      conn.stopReason === "stopped" ||
      conn.stopReason === "stop_all"
    ) {
      return "ended";
    }
    return "ended";
  }

  private startConnectionTimers(conn: WorkerConnection): void {
    const interval = Math.max(20, this.heartbeatIntervalMs);
    conn.heartbeatTimer = setInterval(() => {
      if (conn.mode !== "session") return;
      try {
        conn.channel.sendControl({
          type: "heartbeat",
          ts: this.now(),
          role: "worker",
        });
      } catch {
        this.onConnectionEnded(conn);
      }
    }, interval);
    conn.heartbeatTimer.unref?.();
    conn.staleTimer = setInterval(() => {
      if (conn.mode !== "session") return;
      if (this.now() - conn.lastInboundAt > interval * HEARTBEAT_MISSED_LIMIT) {
        this.audit(
          conn.config.base_id,
          "session_stale",
          "offline: missed heartbeats",
          "denied",
        );
        this.onConnectionEnded(conn);
        try {
          conn.socket.destroy();
        } catch {
          // Already closed.
        }
      }
    }, interval);
    conn.staleTimer.unref?.();
  }

  private onConnectionEnded(conn: WorkerConnection): void {
    if (conn.mode !== "closed") {
      conn.mode = "closed";
      conn.inbox.close();
      if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
      if (conn.staleTimer) clearInterval(conn.staleTimer);
      disconnect(conn.state);
      this.cancelAllWork(conn);
      if (conn.stopReason === null || conn.stopReason === "connection_lost") {
        if (this.auditMemory.length < MAX_WORKER_AUDIT_MEMORY) {
          // Plain session activity entry; no payload or key.
          this.audit(
            conn.config.base_id,
            "disconnect",
            "session ended",
            "allowed",
          );
        }
      }
    }
    conn.resolveEnded();
  }

  private cancelAllWork(conn: WorkerConnection): void {
    conn.pendingExecs.clear();
    for (const controller of conn.approving.values()) controller.abort();
    conn.approving.clear();
    conn.pendingWrites.clear();
    for (const job of conn.runningJobs.values()) {
      try {
        job.controller.abort();
      } catch {
        // Already aborted.
      }
    }
    conn.inFlight.clear();
  }

  private closeConn(conn: WorkerConnection): void {
    try {
      conn.channel.close();
    } catch {
      // Already closed.
    }
    try {
      conn.socket.destroy();
    } catch {
      // Already closed.
    }
    this.onConnectionEnded(conn);
  }

  // -------------------------------------------------------------------------
  // Session frame dispatch
  // -------------------------------------------------------------------------

  private async dispatchSessionFrame(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    if (conn.mode !== "session") return;
    switch (frame.type) {
      case "heartbeat":
        conn.state.last_heartbeat_at = this.now();
        conn.state.connected = true;
        return;
      case "set_policy":
        await this.handleSetPolicy(conn, frame);
        return;
      case "folder_request":
        await this.handleFolderRequest(conn, frame);
        return;
      case "revoke_grant":
        this.handleRevokeGrant(conn, frame);
        return;
      case "fs_list":
        await this.handleFsList(conn, frame);
        return;
      case "fs_read":
        await this.handleFsRead(conn, frame);
        return;
      case "fs_write":
        this.handleFsWriteStart(conn, frame);
        return;
      case "fs_diff":
        await this.handleFsDiff(conn, frame);
        return;
      case "fs_tree":
        await this.handleFsTree(conn, frame);
        return;
      case "fs_snapshot":
        await this.handleFsSnapshot(conn, frame);
        return;
      case "fs_restore":
        await this.handleFsRestore(conn, frame);
        return;
      case "exec_request":
        await this.handleExecRequest(conn, frame);
        return;
      case "exec_approval":
        void this.handleExecApproval(conn, frame);
        return;
      case "exec_denied": {
        const reqId = typeof frame.req_id === "string" ? frame.req_id : "";
        const pending = conn.pendingExecs.get(reqId);
        if (pending) {
          conn.pendingExecs.delete(reqId);
          this.audit(
            conn.config.base_id,
            "exec_approval",
            `denied by host: ${String(frame.reason ?? "host_denied").slice(0, 32)}`,
            "denied",
            pending.hash,
          );
        }
        const approving = conn.approving.get(reqId);
        if (approving) {
          approving.abort();
          conn.approving.delete(reqId);
        }
        return;
      }
      case "job_cancel":
        this.handleJobCancel(conn, frame);
        return;
      case "stop_all":
        this.handleStopAll(conn, frame);
        return;
      case "revoke":
        this.handleRevoke(conn, frame);
        return;
      case "error":
        this.handleHostError(conn, frame);
        return;
      default:
        this.closeConn(conn);
    }
  }

  private safeSend(
    conn: WorkerConnection,
    frame: Parameters<FrameChannel["sendControl"]>[0],
  ): boolean {
    if (conn.mode !== "session") return false;
    try {
      conn.channel.sendControl(frame);
      return true;
    } catch {
      return false;
    }
  }

  private async handleSetPolicy(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    if (frame.base_id !== conn.config.base_id) {
      this.closeConn(conn);
      return;
    }
    const policyValue = frame.policy;
    if (
      typeof policyValue !== "string" ||
      !(BASE_POLICY_LIST as readonly string[]).includes(policyValue)
    ) {
      this.safeSend(conn, {
        type: "policy_ack",
        base_id: conn.config.base_id,
        policy: (policyValue ?? "read_only") as BasePolicy,
        ok: false,
        error: "invalid_policy",
      });
      return;
    }
    const policy = policyValue as BasePolicy;
    const now = this.now();
    if (policy === "full") {
      if (this.isElevated()) {
        this.audit(
          conn.config.base_id,
          "policy_ack",
          "refused: full policy while elevated",
          "denied",
        );
        this.safeSend(conn, {
          type: "policy_ack",
          base_id: conn.config.base_id,
          policy,
          ok: false,
          error: "elevated_full_refused",
        });
        this.status(
          "Refusing full policy: the worker is running as root or Administrator.",
        );
        return;
      }
      if (!conn.config.local_consent || !conn.state.local_consent) {
        const answer = await this.prompter.ask(
          "Full policy allows approved commands on this computer. Allow commands on this computer? Type y to allow: ",
        );
        const allowed = answer !== null && /^(y|yes)$/i.test(answer.trim());
        if (!allowed) {
          this.audit(
            conn.config.base_id,
            "policy_ack",
            "refused: local command consent denied",
            "denied",
          );
          this.safeSend(conn, {
            type: "policy_ack",
            base_id: conn.config.base_id,
            policy,
            ok: false,
            error: "local_consent_denied",
          });
          return;
        }
        const consentResult = setLocalConsent(
          conn.state,
          true,
          LOCAL_USER,
          now,
        );
        if (!consentResult.ok) {
          this.safeSend(conn, {
            type: "policy_ack",
            base_id: conn.config.base_id,
            policy,
            ok: false,
            error: "consent_failed",
          });
          return;
        }
        conn.config = { ...conn.config, local_consent: true };
      }
    }
    try {
      conn.workspace.applyPolicy(policy);
    } catch {
      this.safeSend(conn, {
        type: "policy_ack",
        base_id: conn.config.base_id,
        policy,
        ok: false,
        error: "invalid_policy",
      });
      return;
    }
    conn.state.policy = policy;
    const updated: WorkerConfig = { ...conn.config, policy };
    try {
      this.persistConfig(updated);
    } catch {
      this.safeSend(conn, {
        type: "policy_ack",
        base_id: conn.config.base_id,
        policy,
        ok: false,
        error: "state_failed",
      });
      return;
    }
    conn.config = updated;
    const ack = this.safeSend(conn, {
      type: "policy_ack",
      base_id: updated.base_id,
      policy,
      ok: true,
    });
    if (ack) {
      this.audit(
        updated.base_id,
        "policy_change",
        `policy ${policy}`,
        "allowed",
      );
      this.status(`Policy changed to ${policy}.`);
      if (policy === "full") this.printNoIsolationOnce();
    }
  }

  private resolveGrantPath(grant: WorkerGrant, relPath: string): string {
    if (!isSafeRelPath(relPath))
      throw new WorkerRuntimeError("invalidPath", "The path is not valid.");
    const base = resolve(grant.path);
    const target = resolve(base, relPath);
    if (target !== base && !target.startsWith(`${base}${sep}`)) {
      throw new WorkerRuntimeError("invalidPath", "The path is not valid.");
    }
    return target;
  }

  private handleRevokeGrant(conn: WorkerConnection, frame: ControlFrame): void {
    const grantId = frame.grant_id;
    if (typeof grantId !== "string") {
      this.closeConn(conn);
      return;
    }
    const next = conn.config.grants.filter(
      (grant) => grant.grant_id !== grantId,
    );
    if (next.length === conn.config.grants.length) return;
    try {
      const updated: WorkerConfig = { ...conn.config, grants: next };
      this.persistConfig(updated);
      conn.config = updated;
      conn.grants = new Map(
        next.map((grant) => [grant.grant_id, { ...grant }]),
      );
      conn.state.folders = foldersFromGrants(next);
      conn.workspace = new BaseWorkspace({
        baseId: updated.base_id,
        folders: conn.state.folders,
        policy: updated.policy,
        now: () => new Date(this.now()).toISOString(),
      });
      this.audit(
        updated.base_id,
        "revoke_grant",
        "folder grant removed",
        "allowed",
      );
    } catch {
      this.closeConn(conn);
    }
  }

  private async handleFolderRequest(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    const candidatePath = frame.candidate_path as string;
    const mode = frame.mode === "ro" ? "ro" : "rw";
    const answer = await this.askFolderConsent(candidatePath, mode);
    let grant: WorkerGrant | null = null;
    if (answer.allowed) {
      const probe: PairedBaseRecord = localRecordFromConfig(
        { ...conn.config, grants: [] },
        this.identity?.publicKey ?? "",
      );
      try {
        grantFolder(
          probe,
          candidatePath,
          mode,
          new Date(this.now()).toISOString(),
          answer.allowSensitive ? { allowSensitive: true } : {},
        );
        const granted = probe.folders[0];
        if (
          granted &&
          !conn.config.grants.some((existing) => existing.path === granted.path)
        ) {
          grant = {
            grant_id: `g-${randomBytes(8).toString("hex")}`,
            path: granted.path,
            mode: granted.mode,
            granted_at: granted.granted_at,
          };
        }
      } catch {
        grant = null;
      }
    }
    if (!grant) {
      this.safeSend(conn, {
        type: "grant_folder",
        req_id: reqId,
        allowed: false,
      });
      this.audit(
        conn.config.base_id,
        "grant_folder",
        "folder denied at Base",
        "denied",
      );
      return;
    }
    const next = [...conn.config.grants, grant];
    try {
      const updated: WorkerConfig = { ...conn.config, grants: next };
      this.persistConfig(updated);
      conn.config = updated;
      conn.grants.set(grant.grant_id, grant);
      conn.state.folders = foldersFromGrants(next);
      conn.workspace = new BaseWorkspace({
        baseId: updated.base_id,
        folders: conn.state.folders,
        policy: updated.policy,
        now: () => new Date(this.now()).toISOString(),
      });
    } catch {
      this.safeSend(conn, {
        type: "grant_folder",
        req_id: reqId,
        allowed: false,
      });
      return;
    }
    this.safeSend(conn, {
      type: "grant_folder",
      req_id: reqId,
      allowed: true,
      path: grant.path,
      mode: grant.mode,
      grant_id: grant.grant_id,
    });
    this.audit(
      conn.config.base_id,
      "grant_folder",
      `folder granted (${grant.mode})`,
      "allowed",
    );
  }

  private findGrant(
    conn: WorkerConnection,
    grantId: unknown,
  ): WorkerGrant | null {
    if (typeof grantId !== "string") return null;
    return conn.grants.get(grantId) ?? null;
  }

  // -------------------------------------------------------------------------
  // File operations (BaseWorkspace)
  // -------------------------------------------------------------------------

  private async handleFsList(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    const grant = this.findGrant(conn, frame.grant_id);
    if (!grant) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "outsideGrant",
      });
      return;
    }
    try {
      const abs = this.resolveGrantPath(grant, frame.rel_path as string);
      const entries = await conn.workspace.list(abs);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        entries,
      });
      this.audit(conn.config.base_id, "fs_list", "listed folder", "allowed");
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_list", `denied: ${code}`, "denied");
    }
  }

  private async handleFsRead(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    const grant = this.findGrant(conn, frame.grant_id);
    if (!grant) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "outsideGrant",
      });
      return;
    }
    try {
      const abs = this.resolveGrantPath(grant, frame.rel_path as string);
      const offset = typeof frame.offset === "number" ? frame.offset : 0;
      const len = typeof frame.len === "number" ? frame.len : MAX_FILE_BYTES;
      const read = await conn.workspace.read(abs, { maxBytes: MAX_FILE_BYTES });
      const full = Buffer.from(read.text, "utf8");
      if (offset > full.length) {
        this.safeSend(conn, {
          type: "fs_result",
          req_id: reqId,
          ok: false,
          error: "invalidInput",
        });
        return;
      }
      const slice = full.subarray(offset, Math.min(full.length, offset + len));
      const sha = sha256Hex(slice);
      const chunks = splitFileChunks(slice, MAX_CHUNK_BYTES);
      if (
        !this.safeSend(conn, {
          type: "fs_result",
          req_id: reqId,
          ok: true,
          sha256: sha,
          size: slice.length,
        })
      ) {
        return;
      }
      let chunkOffset = 0;
      for (let index = 0; index < chunks.length; index++) {
        const piece = chunks[index]!;
        const final = index === chunks.length - 1;
        conn.budget.add(reqId, piece.length);
        conn.channel.sendChunk({
          reqId,
          offset: chunkOffset,
          data: piece,
          final,
        });
        chunkOffset += piece.length;
      }
      this.audit(conn.config.base_id, "fs_read", "read file", "allowed");
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_read", `denied: ${code}`, "denied");
    }
  }

  private handleFsWriteStart(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): void {
    const reqId = frame.req_id as string;
    const grant = this.findGrant(conn, frame.grant_id);
    if (!grant) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "outsideGrant",
      });
      return;
    }
    const relPath = frame.rel_path;
    const mode = frame.mode;
    const size = frame.size;
    if (
      !isSafeRelPath(relPath) ||
      (mode !== "create" && mode !== "replace" && mode !== "patch") ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0
    ) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "invalidInput",
      });
      return;
    }
    if (size > MAX_FILE_BYTES) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "tooLarge",
      });
      return;
    }
    if (conn.pendingWrites.has(reqId) || conn.inFlight.count >= 32) {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "too_many_requests",
      });
      return;
    }
    const expected = frame.expected_sha256;
    if (expected !== undefined && expected !== null) {
      if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) {
        this.safeSend(conn, {
          type: "fs_result",
          req_id: reqId,
          ok: false,
          error: "invalidInput",
        });
        return;
      }
    }
    if (mode === "replace" && typeof expected !== "string") {
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: "invalidInput",
      });
      return;
    }
    try {
      conn.inFlight.acquire(reqId);
      const receiver = new ChunkReceiver({
        reqId,
        expectedSize: size,
        maxBytes: MAX_FILE_BYTES,
      });
      const pending: PendingWorkerWrite = {
        req_id: reqId,
        grant,
        rel_path: relPath,
        mode,
        size,
        ...(typeof expected === "string" ? { expectedSha256: expected } : {}),
        receiver,
      };
      conn.pendingWrites.set(reqId, pending);
    } catch (error) {
      conn.inFlight.release(reqId);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: errorCode(error),
      });
    }
  }

  private handleChunk(conn: WorkerConnection, chunk: ReceivedChunk): void {
    if (conn.mode !== "session") return;
    const pending = conn.pendingWrites.get(chunk.req_id);
    if (!pending) {
      // A chunk for an unknown write is a protocol error: fail closed.
      this.closeConn(conn);
      return;
    }
    try {
      conn.budget.add(chunk.req_id, chunk.data.length);
      pending.receiver.push(chunk);
    } catch (error) {
      conn.pendingWrites.delete(chunk.req_id);
      conn.inFlight.release(chunk.req_id);
      const raw = errorCode(error);
      const code = raw === "hash_mismatch" ? "conflict" : "writeFailed";
      this.safeSend(conn, {
        type: "fs_result",
        req_id: chunk.req_id,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_write", `failed: ${code}`, "denied");
      return;
    }
    if (pending.receiver.isFinished) {
      conn.pendingWrites.delete(chunk.req_id);
      void this.finishWrite(conn, pending).finally(() => {
        conn.inFlight.release(pending.req_id);
      });
    }
  }

  private async finishWrite(
    conn: WorkerConnection,
    pending: PendingWorkerWrite,
  ): Promise<void> {
    const reqId = pending.req_id;
    let text: string;
    try {
      // expected_sha256 is the hash of the file being replaced, checked
      // against the current file by BaseWorkspace.write below; it is not the
      // hash of the incoming bytes.
      const assembled = pending.receiver.finish();
      text = new TextDecoder("utf-8", { fatal: true }).decode(assembled.data);
    } catch (error) {
      const raw = errorCode(error);
      const code = raw === "hash_mismatch" ? "conflict" : "writeFailed";
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_write", `failed: ${code}`, "denied");
      return;
    }
    let abs = "";
    try {
      abs = this.resolveGrantPath(pending.grant, pending.rel_path);
      if (pending.mode === "create") {
        let exists = true;
        try {
          await conn.workspace.stat(abs);
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            (error as { code?: string }).code === "notFound"
          ) {
            exists = false;
          } else {
            exists = true;
          }
        }
        if (exists) {
          this.safeSend(conn, {
            type: "fs_result",
            req_id: reqId,
            ok: false,
            error: "conflict",
          });
          this.audit(
            conn.config.base_id,
            "fs_write",
            "denied: conflict",
            "denied",
          );
          return;
        }
      }
      const written = await conn.workspace.write(
        abs,
        text,
        pending.expectedSha256 !== undefined
          ? { expectedSha256: pending.expectedSha256 }
          : undefined,
      );
      const treeHash = await conn.workspace.treeHash();
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        sha256: written.sha256,
        size: written.bytes,
        changed: written.changed,
        tree_hash: treeHash,
      });
      this.audit(conn.config.base_id, "fs_write", "wrote file", "allowed");
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_write", `denied: ${code}`, "denied");
    }
  }

  private async handleFsDiff(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    try {
      const diff = await conn.workspace.diff();
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        files: diff.files,
      });
      this.audit(conn.config.base_id, "fs_diff", "diff computed", "allowed");
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_diff", `denied: ${code}`, "denied");
    }
  }

  private async handleFsTree(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    try {
      const treeHash = await conn.workspace.treeHash();
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        tree_hash: treeHash,
      });
      this.audit(
        conn.config.base_id,
        "fs_tree",
        "tree hash computed",
        "allowed",
      );
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(conn.config.base_id, "fs_tree", `denied: ${code}`, "denied");
    }
  }

  private async handleFsSnapshot(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    try {
      const snap = await conn.workspace.snapshot();
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        snapshot_id: snap.id,
        file_count: snap.fileCount,
        tree_hash: snap.treeHash,
      });
      this.audit(
        conn.config.base_id,
        "fs_snapshot",
        "snapshot created",
        "allowed",
      );
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(
        conn.config.base_id,
        "fs_snapshot",
        `denied: ${code}`,
        "denied",
      );
    }
  }

  private async handleFsRestore(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    try {
      const restored = await conn.workspace.restore(
        frame.snapshot_id as string,
      );
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: true,
        restored: restored.restored,
        deleted: restored.deleted,
        tree_hash: restored.treeHash,
      });
      this.audit(
        conn.config.base_id,
        "fs_restore",
        "snapshot restored",
        "allowed",
      );
    } catch (error) {
      const code = errorCode(error);
      this.safeSend(conn, {
        type: "fs_result",
        req_id: reqId,
        ok: false,
        error: code,
      });
      this.audit(
        conn.config.base_id,
        "fs_restore",
        `denied: ${code}`,
        "denied",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Execute
  // -------------------------------------------------------------------------

  private async handleExecRequest(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    const deny = (reason: string, detail?: string): void => {
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: reason.slice(0, 64),
        ...(detail !== undefined ? { detail: detail.slice(0, 200) } : {}),
      });
      this.audit(
        conn.config.base_id,
        "exec_request",
        `denied: ${reason}`,
        "denied",
      );
    };
    if (this.isElevated() && conn.config.policy === "full") {
      deny(
        "policy",
        "Full policy is not allowed when the worker runs as root or Administrator.",
      );
      return;
    }
    if (conn.config.policy !== "full" || conn.state.policy !== "full") {
      deny("policy");
      return;
    }
    if (!conn.config.local_consent || !conn.state.local_consent) {
      deny("consent");
      return;
    }
    const grant = this.findGrant(conn, frame.grant_id);
    if (!grant) {
      deny(
        "invalid_request",
        "The working folder is outside the granted folders.",
      );
      return;
    }
    if (typeof frame.cwd !== "string" || !isAbsolute(frame.cwd)) {
      deny("invalid_request", "The working folder is not valid.");
      return;
    }
    const cwd = resolve(frame.cwd);
    const grantRoot = resolve(grant.path);
    const insideGrant =
      cwd === grantRoot || cwd.startsWith(`${grantRoot}${sep}`);
    if (!insideGrant) {
      deny(
        "invalid_request",
        "The working folder is outside the granted folders.",
      );
      return;
    }
    const confined = await checkConfinedPath(
      conn.state.folders,
      cwd,
      "read",
      conn.config.policy,
    );
    if (!confined.ok) {
      deny("invalid_request", WORKER_CODE_MESSAGE(confined.code));
      return;
    }
    try {
      const stat = await conn.workspace.stat(cwd);
      if (stat.kind !== "dir") {
        deny("invalid_request", "The working folder is not a folder.");
        return;
      }
    } catch {
      deny("invalid_request", "The working folder is not available.");
      return;
    }
    const argvRaw = frame.argv;
    if (
      !Array.isArray(argvRaw) ||
      argvRaw.some((item) => typeof item !== "string")
    ) {
      deny("invalid_request");
      return;
    }
    const argv = argvRaw as string[];
    if (
      typeof frame.stdin_sha256 === "string" &&
      frame.stdin_sha256 !== EMPTY_SHA256
    ) {
      deny(
        "invalid_request",
        "Command input is not supported in this protocol version.",
      );
      return;
    }
    const envDiff =
      frame.env_diff &&
      typeof frame.env_diff === "object" &&
      !Array.isArray(frame.env_diff)
        ? (frame.env_diff as Record<string, string>)
        : undefined;
    const purpose =
      typeof frame.purpose === "string" && frame.purpose.trim().length > 0
        ? frame.purpose.trim().slice(0, 200)
        : `Run ${argv[0] ?? "command"}`.slice(0, 200);
    const request: ExecRequest = {
      session_id: conn.sessionId,
      request_id: reqId,
      command: argv.join(" "),
      argv,
      cwd,
      purpose,
      ...(envDiff !== undefined ? { env_diff: envDiff } : {}),
      ...(typeof frame.timeout_secs === "number"
        ? { timeout_secs: frame.timeout_secs }
        : {}),
      ...(typeof frame.output_cap === "number"
        ? { output_cap: frame.output_cap }
        : {}),
      ...(typeof frame.stdin_sha256 === "string"
        ? { stdin_sha256: frame.stdin_sha256 }
        : {}),
    };
    const valid = validateExecRequest(request);
    if (!valid.ok) {
      deny("invalid_request");
      return;
    }
    const normalized = valid.request;
    if (
      conn.pendingExecs.has(reqId) ||
      conn.approving.has(reqId) ||
      conn.runningJobs.has(reqId)
    ) {
      deny("approval_already_used");
      return;
    }
    let hash: string;
    try {
      hash = hashExecRequest(conn.sessionId, normalized);
    } catch {
      deny("invalid_request");
      return;
    }
    conn.pendingExecs.set(reqId, {
      request: normalized,
      hash,
      created_at: this.now(),
    });
    this.safeSend(conn, {
      type: "exec_pending",
      req_id: reqId,
      request_hash: hash,
    });
    this.audit(
      conn.config.base_id,
      "exec_request",
      "awaiting host approval",
      "allowed",
      hash,
    );
  }

  private async handleExecApproval(
    conn: WorkerConnection,
    frame: ControlFrame,
  ): Promise<void> {
    const reqId = frame.req_id as string;
    const pending = conn.pendingExecs.get(reqId);
    if (!pending) {
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "approval_not_found",
      });
      return;
    }
    if (conn.approving.has(reqId)) {
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "approval_already_used",
      });
      return;
    }
    const deny = (reason: string): void => {
      conn.approving.delete(reqId);
      conn.pendingExecs.delete(reqId);
      this.safeSend(conn, { type: "exec_denied", req_id: reqId, reason });
      this.audit(
        conn.config.base_id,
        "exec_approval",
        `denied: ${reason}`,
        "denied",
        pending.hash,
      );
    };
    if (frame.request_hash !== pending.hash) {
      deny("request_mismatch");
      return;
    }
    const token = frame.approval_token;
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
      deny("approval_not_found");
      return;
    }
    const approvedAt = frame.approved_at;
    if (typeof approvedAt !== "number" || !Number.isFinite(approvedAt)) {
      deny("approval_expired");
      return;
    }
    const now = this.now();
    if (approvedAt > now + 60_000 || now - approvedAt > 5 * 60 * 1000) {
      deny("approval_expired");
      return;
    }
    const controller = new AbortController();
    conn.approving.set(reqId, controller);
    const askLocal = frame.ask_local === true || this.effectiveAskLocal();
    if (askLocal) {
      const card = buildApprovalCard({
        request: pending.request,
        baseName: conn.config.name,
        policy: "full",
      });
      const lines = [
        "Allow this command on this computer?",
        `  ${card.argv.join(" ")}`,
        `  Folder: ${card.cwd}`,
        `  Timeout: ${card.timeout_secs}s, output cap: ${card.output_cap} bytes`,
      ];
      if (Object.keys(card.env_diff).length > 0) {
        lines.push(
          `  Env: ${Object.entries(card.env_diff)
            .map(([name, value]) => `${name}=${value}`)
            .join(", ")}`,
        );
      }
      const answer = await this.prompter.ask(
        `${lines.join("\n")}\nType y to run: `,
      );
      conn.approving.delete(reqId);
      if (
        conn.mode !== "session" ||
        conn.stopReason !== null ||
        controller.signal.aborted ||
        !conn.pendingExecs.has(reqId)
      ) {
        conn.pendingExecs.delete(reqId);
        this.safeSend(conn, {
          type: "exec_denied",
          req_id: reqId,
          reason: "cancelled",
        });
        return;
      }
      if (answer === null || !/^(y|yes)$/i.test(answer.trim())) {
        conn.pendingExecs.delete(reqId);
        this.safeSend(conn, {
          type: "exec_denied",
          req_id: reqId,
          reason: "local_denied",
        });
        this.audit(
          conn.config.base_id,
          "exec_approval",
          "denied: local user",
          "denied",
          pending.hash,
        );
        return;
      }
    } else {
      conn.approving.delete(reqId);
    }
    conn.pendingExecs.delete(reqId);
    if (conn.mode !== "session" || conn.stopReason !== null) {
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "stopped",
      });
      return;
    }
    const ttl = Math.max(1, 5 * 60 * 1000 - Math.max(0, now - approvedAt));
    const registered = requestApproval(conn.state, pending.request, now, ttl, {
      token,
    });
    if (!registered.ok) {
      const reason =
        registered.error === EXEC_ERRORS.approvalAlreadyUsed
          ? "approval_already_used"
          : registered.error === EXEC_ERRORS.approvalExpired
            ? "approval_expired"
            : "approval_not_found";
      this.safeSend(conn, { type: "exec_denied", req_id: reqId, reason });
      this.audit(
        conn.config.base_id,
        "exec_approval",
        `denied: ${reason}`,
        "denied",
        pending.hash,
      );
      return;
    }
    const approved = approve(conn.state, token, LOCAL_USER, now);
    if (!approved.ok) {
      conn.pendingExecs.delete(reqId);
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "approval_not_found",
      });
      return;
    }
    this.audit(
      conn.config.base_id,
      "exec_approval",
      "approved; command started",
      "allowed",
      pending.hash,
    );
    this.status(
      `Command started: ${(pending.request.argv?.[0] ?? "command").slice(0, 80)} (${reqId})`,
    );

    const jobController = controller;
    const jobPromise = (async () => {
      try {
        const outcome = await executeApproved(
          conn.state,
          token,
          pending.request,
          {
            runner: this.runner,
            nowMs: this.now(),
            ...(pending.request.env_diff !== undefined
              ? { env: pending.request.env_diff }
              : {}),
            signal: jobController.signal,
            onOutput: (stream, chunk) =>
              this.sendExecOutputData(conn, reqId, stream, chunk),
          },
        );
        if (conn.mode !== "session") return;
        if (outcome.ok) {
          const r = outcome.result;
          this.safeSend(conn, {
            type: "exec_output",
            req_id: reqId,
            stream: "stdout",
            data: "",
            done: true,
            exit_code: r.exit_code,
            cancelled: r.cancelled,
            truncated: r.truncated,
            timed_out: r.timed_out,
            duration_ms: r.duration_ms,
          });
          this.audit(
            conn.config.base_id,
            "exec_done",
            `exit ${r.exit_code}${r.timed_out ? " (timed out)" : ""}${r.cancelled ? " (cancelled)" : ""}`,
            "allowed",
            pending.hash,
          );
          this.status(
            `Command exited: code ${r.exit_code}${r.timed_out ? " (timed out)" : ""}${r.cancelled ? " (cancelled)" : ""} (${(
              pending.request.argv?.[0] ?? "command"
            ).slice(0, 80)})`,
          );
        } else {
          const reason =
            outcome.error === EXEC_ERRORS.runnerFailed
              ? "runner_failed"
              : "exec_failed";
          this.safeSend(conn, { type: "exec_denied", req_id: reqId, reason });
          this.audit(
            conn.config.base_id,
            "exec_done",
            `failed: ${reason}`,
            "denied",
            pending.hash,
          );
          this.status(
            `Command failed to start: ${(pending.request.argv?.[0] ?? "command").slice(0, 80)}`,
          );
        }
      } catch {
        this.safeSend(conn, {
          type: "exec_denied",
          req_id: reqId,
          reason: "exec_failed",
        });
      } finally {
        conn.runningJobs.delete(reqId);
        conn.inFlight.release(reqId);
      }
    })();
    conn.runningJobs.set(reqId, {
      promise: jobPromise,
      controller: jobController,
    });
    void jobPromise;
  }

  private sendExecOutputData(
    conn: WorkerConnection,
    reqId: string,
    stream: "stdout" | "stderr",
    chunk: string,
  ): void {
    if (conn.mode !== "session" || chunk.length === 0) return;
    const bytes = Buffer.from(chunk, "utf8");
    for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK_BYTES) {
      const piece = bytes.subarray(
        offset,
        Math.min(bytes.length, offset + MAX_CHUNK_BYTES),
      );
      const text = piece.toString("utf8");
      if (text.length === 0) continue;
      if (
        !this.safeSend(conn, {
          type: "exec_output",
          req_id: reqId,
          stream,
          data: text,
          done: false,
        })
      ) {
        return;
      }
    }
  }

  private handleJobCancel(conn: WorkerConnection, frame: ControlFrame): void {
    const reqId = frame.req_id as string;
    const pending = conn.pendingExecs.get(reqId);
    if (pending) {
      // A local-consent prompt may still be open for this request; abort it
      // before deleting the pending record so a later "y" cannot spawn.
      const approving = conn.approving.get(reqId);
      if (approving) {
        approving.abort();
        conn.approving.delete(reqId);
      }
      conn.pendingExecs.delete(reqId);
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "cancelled",
      });
      this.audit(
        conn.config.base_id,
        "job_cancel",
        "pending command cancelled",
        "allowed",
        pending.hash,
      );
      return;
    }
    const approving = conn.approving.get(reqId);
    if (approving) {
      approving.abort();
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: reqId,
        reason: "cancelled",
      });
      return;
    }
    const job = conn.runningJobs.get(reqId);
    if (job) {
      job.controller.abort();
      this.audit(
        conn.config.base_id,
        "job_cancel",
        "running command cancelled",
        "allowed",
      );
    }
  }

  private handleStopAll(conn: WorkerConnection, _frame: ControlFrame): void {
    conn.stopReason = "stop_all";
    stopEverything(conn.state, this.now());
    for (const pending of conn.pendingExecs.values()) {
      this.safeSend(conn, {
        type: "exec_denied",
        req_id: pending.request.request_id,
        reason: "stopped",
      });
    }
    conn.pendingExecs.clear();
    this.cancelAllWork(conn);
    this.audit(
      conn.config.base_id,
      "stop_all",
      "stopped everything on this Base",
      "allowed",
    );
    this.status("Stopped by the desktop.");
    this.exitReason = "stopped_by_host";
    this.stopping = true;
    this.closeConn(conn);
  }

  private handleRevoke(conn: WorkerConnection, frame: ControlFrame): void {
    if (frame.base_id !== conn.config.base_id) {
      this.closeConn(conn);
      return;
    }
    conn.stopReason = "revoked";
    this.cancelAllWork(conn);
    conn.pendingExecs.clear();
    this.audit(
      conn.config.base_id,
      "revoke",
      "Base revoked by the desktop",
      "allowed",
    );
    this.status("This Base was revoked. Pair it again with a new join line.");
    this.exitReason = "revoked";
    this.stopping = true;
    this.closeConn(conn);
    this.wipePairedState(conn.config.base_id);
  }

  private handleHostError(conn: WorkerConnection, frame: ControlFrame): void {
    const reqId = typeof frame.req_id === "string" ? frame.req_id : null;
    if (reqId) {
      const pending = conn.pendingExecs.get(reqId);
      if (pending) {
        conn.pendingExecs.delete(reqId);
        this.audit(
          conn.config.base_id,
          "exec_approval",
          "denied by host error",
          "denied",
          pending.hash,
        );
      }
      conn.pendingWrites.delete(reqId);
      conn.inFlight.release(reqId);
    }
  }
}

function WORKER_CODE_MESSAGE(code: WorkerErrorCode): string {
  switch (code) {
    case "outsideGrant":
      return "The working folder is outside the granted folders.";
    case "policyDenied":
      return "This Base policy does not allow that action.";
    case "readOnlyFolder":
      return "This folder is read-only.";
    default:
      return "The working folder is not valid.";
  }
}
