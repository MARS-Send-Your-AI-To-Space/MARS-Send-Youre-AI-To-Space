/**
 * Verify a MARS worker artifact against its signed manifest.
 *
 *   bun scripts/verify-worker-artifact.ts verify \
 *     --manifest manifest.json --signature manifest.json.sig \
 *     --artifact mars-worker-linux-x64 \
 *     --public-key <pem | base64url SPKI | @file> [--target bun-linux-x64]
 *
 * The public key may also be set with MARS_WORKER_PUBLIC_KEY. The manifest
 * signature (Ed25519 over the exact manifest bytes) is checked first, then the
 * artifact SHA-256 and size. This tool never executes the artifact.
 */
import {
  defaultTargetForPlatform,
  isWorkerTarget,
  loadManifestFile,
  selectArtifact,
  verifyWorkerArtifact,
  WorkerArtifactError,
  type WorkerTarget,
} from "./worker-artifacts";

function parseFlags(args: string[]): Record<string, string> {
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

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (command === "select") {
    const manifestPath = flags.manifest;
    const targetRaw = flags.target ?? defaultTargetForPlatform();
    if (!manifestPath || !isWorkerTarget(targetRaw)) {
      throw new WorkerArtifactError(
        manifestPath ? "target_invalid" : "config_invalid",
      );
    }
    const { manifest } = loadManifestFile(manifestPath);
    const entry = selectArtifact(manifest, targetRaw);
    console.log(entry.file);
    return 0;
  }
  if (command === "verify") {
    const manifestPath = flags.manifest;
    const signaturePath = flags.signature;
    const artifactPath = flags.artifact;
    const publicKey =
      flags["public-key"] ?? process.env.MARS_WORKER_PUBLIC_KEY ?? "";
    if (!manifestPath || !signaturePath || !artifactPath) {
      throw new WorkerArtifactError("config_invalid");
    }
    let target: WorkerTarget | undefined;
    if (flags.target !== undefined) {
      if (!isWorkerTarget(flags.target))
        throw new WorkerArtifactError("target_invalid");
      target = flags.target;
    }
    const verified = verifyWorkerArtifact({
      manifestPath,
      signaturePath,
      artifactPath,
      publicKey,
      ...(target !== undefined ? { target } : {}),
    });
    console.log(
      JSON.stringify({
        ok: true,
        target: verified.artifact.target,
        file: verified.artifact.file,
        sha256: verified.sha256,
        size: verified.artifact.size,
        version: verified.manifest.version,
      }),
    );
    return 0;
  }
  throw new WorkerArtifactError("config_invalid");
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    const message =
      error instanceof WorkerArtifactError
        ? error.message
        : "The worker artifact verification failed.";
    console.error(`Verification failed: ${message}`);
    process.exitCode = 1;
  }
}
