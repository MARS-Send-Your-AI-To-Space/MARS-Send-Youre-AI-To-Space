/**
 * Worker artifact manifest, signing and verification helpers (B3).
 *
 * A manifest is deterministic JSON:
 *   {"v":1,"name":"mars-worker","version":"...","artifacts":[{target,file,sha256,size},...]}
 * The manifest signature is an Ed25519 signature over the exact manifest file
 * bytes, stored base64 in `<manifest>.sig`. No signing key is ever stored in
 * the repository or in a manifest; the operator supplies the public key to the
 * verifier and the installer.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

export const WORKER_MANIFEST_NAME = "mars-worker";
export const WORKER_TARGETS = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-arm64",
  "bun-windows-x64",
] as const;
export type WorkerTarget = (typeof WORKER_TARGETS)[number];

export interface WorkerArtifactEntry {
  target: WorkerTarget;
  file: string;
  sha256: string;
  size: number;
}

export interface WorkerManifest {
  v: 1;
  name: typeof WORKER_MANIFEST_NAME;
  version: string;
  artifacts: WorkerArtifactEntry[];
}

export interface VerifiedWorkerArtifact {
  manifest: WorkerManifest;
  artifact: WorkerArtifactEntry;
  sha256: string;
  path: string;
}

const ARTIFACT_ERROR_MESSAGES = {
  manifest_invalid: "The worker manifest is not valid.",
  signature_invalid: "The worker manifest signature is not valid.",
  checksum_mismatch: "The worker artifact checksum does not match.",
  artifact_missing: "The worker artifact is missing.",
  public_key_invalid: "The operator public key is not valid.",
  signing_key_invalid: "The signing key is not valid.",
  target_invalid: "The worker target is not valid.",
  insecure_url: "The download URL must use TLS (https://).",
  config_invalid: "The worker artifact configuration is not valid.",
} as const;

export type WorkerArtifactErrorCode = keyof typeof ARTIFACT_ERROR_MESSAGES;

export class WorkerArtifactError extends Error {
  constructor(readonly code: WorkerArtifactErrorCode) {
    super(ARTIFACT_ERROR_MESSAGES[code]);
    this.name = "WorkerArtifactError";
  }
}

const TARGET_SET = new Set<string>(WORKER_TARGETS);
const VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const FILE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;

export function isWorkerTarget(value: string): value is WorkerTarget {
  return TARGET_SET.has(value);
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function targetFileName(target: WorkerTarget): string {
  const suffix = target.slice("bun-".length);
  return target.startsWith("bun-windows-")
    ? `mars-worker-${suffix}.exe`
    : `mars-worker-${suffix}`;
}

export function defaultTargetForPlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): WorkerTarget {
  if (platform === "linux" && arch === "x64") return "bun-linux-x64";
  if (platform === "linux" && arch === "arm64") return "bun-linux-arm64";
  if (platform === "darwin" && arch === "x64") return "bun-darwin-x64";
  if (platform === "darwin" && arch === "arm64") return "bun-darwin-arm64";
  if (platform === "win32" && arch === "x64") return "bun-windows-x64";
  throw new WorkerArtifactError("target_invalid");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateWorkerManifest(input: unknown): WorkerManifest {
  if (!isRecord(input)) throw new WorkerArtifactError("manifest_invalid");
  const { v, name, version, artifacts } = input;
  if (
    v !== 1 ||
    name !== WORKER_MANIFEST_NAME ||
    typeof version !== "string" ||
    !VERSION_RE.test(version) ||
    !Array.isArray(artifacts) ||
    artifacts.length === 0 ||
    artifacts.length > WORKER_TARGETS.length
  ) {
    throw new WorkerArtifactError("manifest_invalid");
  }
  const seenTargets = new Set<string>();
  const seenFiles = new Set<string>();
  const entries: WorkerArtifactEntry[] = [];
  for (const raw of artifacts) {
    if (!isRecord(raw)) throw new WorkerArtifactError("manifest_invalid");
    const { target, file, sha256, size } = raw;
    if (
      typeof target !== "string" ||
      !isWorkerTarget(target) ||
      seenTargets.has(target) ||
      typeof file !== "string" ||
      !FILE_RE.test(file) ||
      file === "." ||
      file === ".." ||
      basename(file) !== file ||
      seenFiles.has(file) ||
      typeof sha256 !== "string" ||
      !SHA256_RE.test(sha256) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > MAX_ARTIFACT_BYTES
    ) {
      throw new WorkerArtifactError("manifest_invalid");
    }
    seenTargets.add(target);
    seenFiles.add(file);
    entries.push({ target, file, sha256, size });
  }
  const ordered = [...entries].sort(
    (a, b) =>
      WORKER_TARGETS.indexOf(a.target) - WORKER_TARGETS.indexOf(b.target),
  );
  return { v: 1, name: WORKER_MANIFEST_NAME, version, artifacts: ordered };
}

/** Deterministic manifest bytes; this is what gets signed and written. */
export function manifestBytes(manifest: WorkerManifest): Buffer {
  const validated = validateWorkerManifest(manifest);
  const text = JSON.stringify({
    v: 1,
    name: WORKER_MANIFEST_NAME,
    version: validated.version,
    artifacts: validated.artifacts.map((entry) => ({
      target: entry.target,
      file: entry.file,
      sha256: entry.sha256,
      size: entry.size,
    })),
  });
  return Buffer.from(text, "utf8");
}

export function loadManifestFile(manifestPath: string): {
  manifest: WorkerManifest;
  raw: Buffer;
} {
  let raw: Buffer;
  try {
    raw = readFileSync(manifestPath);
  } catch {
    throw new WorkerArtifactError("manifest_invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new WorkerArtifactError("manifest_invalid");
  }
  return { manifest: validateWorkerManifest(parsed), raw };
}

function loadSigningKey(privateKeyPem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw new WorkerArtifactError("signing_key_invalid");
  }
  if (key.asymmetricKeyType !== "ed25519")
    throw new WorkerArtifactError("signing_key_invalid");
  return key;
}

export function signManifestBytes(raw: Buffer, privateKeyPem: string): string {
  const key = loadSigningKey(privateKeyPem);
  return sign(null, raw, key).toString("base64");
}

export function signManifestFile(options: {
  manifestPath: string;
  signaturePath: string;
  privateKeyPem: string;
}): void {
  let raw: Buffer;
  try {
    raw = readFileSync(options.manifestPath);
  } catch {
    throw new WorkerArtifactError("manifest_invalid");
  }
  const signature = signManifestBytes(raw, options.privateKeyPem);
  writeFileSync(options.signaturePath, `${signature}\n`, { mode: 0o644 });
}

/**
 * Accept an Ed25519 operator public key as PEM, base64url/base64 SPKI DER, or
 * `@path` pointing at a PEM/DER file.
 */
export function parseOperatorPublicKey(input: string): KeyObject {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new WorkerArtifactError("public_key_invalid");
  let key: KeyObject;
  try {
    if (trimmed.startsWith("@")) {
      const fromFile = readFileSync(trimmed.slice(1));
      const text = fromFile.toString("utf8");
      if (text.includes("BEGIN PUBLIC KEY")) {
        key = createPublicKey(text);
      } else {
        key = createPublicKey({ key: fromFile, format: "der", type: "spki" });
      }
    } else if (trimmed.includes("BEGIN PUBLIC KEY")) {
      key = createPublicKey(trimmed);
    } else {
      const der = Buffer.from(
        trimmed,
        /^[A-Za-z0-9_-]+$/.test(trimmed) ? "base64url" : "base64",
      );
      key = createPublicKey({ key: der, format: "der", type: "spki" });
    }
  } catch {
    throw new WorkerArtifactError("public_key_invalid");
  }
  if (key.asymmetricKeyType !== "ed25519")
    throw new WorkerArtifactError("public_key_invalid");
  return key;
}

export function verifyManifestSignature(
  rawManifest: Buffer,
  signatureBase64: string,
  publicKeyInput: string,
): void {
  const key = parseOperatorPublicKey(publicKeyInput);
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64.trim(), "base64");
  } catch {
    throw new WorkerArtifactError("signature_invalid");
  }
  if (signature.length !== 64)
    throw new WorkerArtifactError("signature_invalid");
  let ok = false;
  try {
    ok = verify(null, rawManifest, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw new WorkerArtifactError("signature_invalid");
}

export function selectArtifact(
  manifest: WorkerManifest,
  target: WorkerTarget,
): WorkerArtifactEntry {
  const entry = manifest.artifacts.find((item) => item.target === target);
  if (!entry) throw new WorkerArtifactError("target_invalid");
  return entry;
}

export function verifyWorkerArtifact(options: {
  manifestPath: string;
  signaturePath: string;
  artifactPath: string;
  publicKey: string;
  target?: WorkerTarget;
}): VerifiedWorkerArtifact {
  const { manifest, raw } = loadManifestFile(options.manifestPath);
  let signature: string;
  try {
    signature = readFileSync(options.signaturePath, "utf8");
  } catch {
    throw new WorkerArtifactError("signature_invalid");
  }
  verifyManifestSignature(raw, signature, options.publicKey);
  let entry: WorkerArtifactEntry;
  if (options.target) {
    entry = selectArtifact(manifest, options.target);
  } else {
    const file = basename(options.artifactPath);
    const found = manifest.artifacts.find((item) => item.file === file);
    if (!found) throw new WorkerArtifactError("target_invalid");
    entry = found;
  }
  let bytes: Buffer;
  try {
    if (
      !existsSync(options.artifactPath) ||
      !statSync(options.artifactPath).isFile()
    ) {
      throw new WorkerArtifactError("artifact_missing");
    }
    bytes = readFileSync(options.artifactPath);
  } catch (error) {
    if (error instanceof WorkerArtifactError) throw error;
    throw new WorkerArtifactError("artifact_missing");
  }
  if (bytes.length !== entry.size)
    throw new WorkerArtifactError("checksum_mismatch");
  const digest = sha256Hex(bytes);
  if (digest !== entry.sha256)
    throw new WorkerArtifactError("checksum_mismatch");
  return {
    manifest,
    artifact: entry,
    sha256: digest,
    path: options.artifactPath,
  };
}

export function writeWorkerManifest(options: {
  dir: string;
  version: string;
  targets: WorkerTarget[];
  privateKeyPem: string;
}): {
  manifestPath: string;
  signaturePath: string;
  manifest: WorkerManifest;
  entries: WorkerArtifactEntry[];
} {
  if (!VERSION_RE.test(options.version))
    throw new WorkerArtifactError("config_invalid");
  if (options.targets.length === 0)
    throw new WorkerArtifactError("target_invalid");
  mkdirSync(options.dir, { recursive: true });
  const entries: WorkerArtifactEntry[] = [];
  for (const target of options.targets) {
    if (!isWorkerTarget(target))
      throw new WorkerArtifactError("target_invalid");
    const file = targetFileName(target);
    const path = join(options.dir, file);
    if (!existsSync(path)) throw new WorkerArtifactError("artifact_missing");
    const bytes = readFileSync(path);
    entries.push({
      target,
      file,
      sha256: sha256Hex(bytes),
      size: bytes.length,
    });
  }
  const manifest = validateWorkerManifest({
    v: 1,
    name: WORKER_MANIFEST_NAME,
    version: options.version,
    artifacts: entries,
  });
  const raw = manifestBytes(manifest);
  const manifestPath = join(options.dir, "manifest.json");
  const signaturePath = `${manifestPath}.sig`;
  writeFileSync(manifestPath, raw, { mode: 0o644 });
  signManifestFile({
    manifestPath,
    signaturePath,
    privateKeyPem: options.privateKeyPem,
  });
  return { manifestPath, signaturePath, manifest, entries: manifest.artifacts };
}

// ---------------------------------------------------------------------------
// CLI used by scripts/build-worker.sh (manifest signing)
// ---------------------------------------------------------------------------

function parseCliFlags(args: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("--")) throw new WorkerArtifactError("config_invalid");
    const eq = arg.indexOf("=");
    if (eq > 2) {
      values[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const value = args[index + 1];
      if (value === undefined) throw new WorkerArtifactError("config_invalid");
      values[arg.slice(2)] = value;
      index += 1;
    }
  }
  return values;
}

function runCli(args: string[]): void {
  const [command, ...rest] = args;
  if (command !== "manifest") throw new WorkerArtifactError("config_invalid");
  const flags = parseCliFlags(rest);
  const dir = flags.dir;
  const version = flags.version;
  const keyPath = flags.key;
  const targetsRaw = flags.targets;
  if (!dir || !version || !keyPath || !targetsRaw) {
    throw new WorkerArtifactError("config_invalid");
  }
  const keyFile = keyPath.startsWith("@") ? keyPath.slice(1) : keyPath;
  let privateKeyPem: string;
  try {
    privateKeyPem = readFileSync(keyFile, "utf8");
  } catch {
    throw new WorkerArtifactError("signing_key_invalid");
  }
  const targets = targetsRaw.split(/[,\s]+/).filter(Boolean);
  for (const target of targets) {
    if (!isWorkerTarget(target))
      throw new WorkerArtifactError("target_invalid");
  }
  const result = writeWorkerManifest({
    dir,
    version,
    targets: targets as WorkerTarget[],
    privateKeyPem,
  });
  for (const entry of result.entries) {
    console.log(`SHA256 ${entry.sha256}  ${entry.file}`);
  }
  console.log(`MANIFEST ${result.manifestPath}`);
  console.log(`SIGNATURE ${result.signaturePath}`);
}

if (import.meta.main) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    const message =
      error instanceof WorkerArtifactError
        ? error.message
        : "The worker manifest could not be built.";
    console.error(message);
    process.exit(1);
  }
}
