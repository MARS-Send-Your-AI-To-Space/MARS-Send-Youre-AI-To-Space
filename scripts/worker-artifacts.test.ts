import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  manifestBytes,
  parseOperatorPublicKey,
  selectArtifact,
  sha256Hex,
  signManifestBytes,
  targetFileName,
  validateWorkerManifest,
  verifyWorkerArtifact,
  WorkerArtifactError,
  type WorkerArtifactErrorCode,
  writeWorkerManifest,
} from "./worker-artifacts";

function makeKeys(): {
  privateKeyPem: string;
  publicKeyPem: string;
  publicKeyBase64: string;
} {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string,
    publicKeyPem: pair.publicKey.export({
      type: "spki",
      format: "pem",
    }) as string,
    publicKeyBase64: Buffer.from(
      pair.publicKey.export({ type: "spki", format: "der" }) as Buffer,
    ).toString("base64url"),
  };
}

function withTempDir<T>(prefix: string, run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectArtifactError(
  fn: () => unknown,
  code: WorkerArtifactErrorCode,
): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(WorkerArtifactError);
  expect((caught as WorkerArtifactError).code).toBe(code);
}

function setupArtifacts(dir: string): {
  keys: ReturnType<typeof makeKeys>;
  artifactPath: string;
  manifestPath: string;
  signaturePath: string;
  artifactBytes: Buffer;
} {
  const keys = makeKeys();
  const artifactName = "mars-worker-linux-x64";
  const artifactBytes = Buffer.from("#!/bin/sh\necho worker\n");
  writeFileSync(join(dir, artifactName), artifactBytes);
  const result = writeWorkerManifest({
    dir,
    version: "1.2.3",
    targets: ["bun-linux-x64"],
    privateKeyPem: keys.privateKeyPem,
  });
  return {
    keys,
    artifactPath: join(dir, artifactName),
    manifestPath: result.manifestPath,
    signaturePath: result.signaturePath,
    artifactBytes,
  };
}

describe("worker artifact manifest and signature", () => {
  test("valid artifact verifies with PEM and base64url operator keys", () => {
    withTempDir("mars-artifacts-", (dir) => {
      const setup = setupArtifacts(dir);
      const verified = verifyWorkerArtifact({
        manifestPath: setup.manifestPath,
        signaturePath: setup.signaturePath,
        artifactPath: setup.artifactPath,
        publicKey: setup.keys.publicKeyPem,
        target: "bun-linux-x64",
      });
      expect(verified.sha256).toBe(sha256Hex(setup.artifactBytes));
      expect(verified.artifact.target).toBe("bun-linux-x64");
      expect(verified.artifact.file).toBe("mars-worker-linux-x64");
      expect(verified.artifact.size).toBe(setup.artifactBytes.length);
      expect(verified.manifest.version).toBe("1.2.3");

      const viaBase64 = verifyWorkerArtifact({
        manifestPath: setup.manifestPath,
        signaturePath: setup.signaturePath,
        artifactPath: setup.artifactPath,
        publicKey: setup.keys.publicKeyBase64,
      });
      expect(viaBase64.sha256).toBe(verified.sha256);

      const manifest = JSON.parse(
        readFileSync(setup.manifestPath, "utf8"),
      ) as unknown;
      expect(validateWorkerManifest(manifest).artifacts).toHaveLength(1);
    });
  });

  test("modified artifact bytes fail the checksum", () => {
    withTempDir("mars-artifacts-", (dir) => {
      const setup = setupArtifacts(dir);
      writeFileSync(
        setup.artifactPath,
        Buffer.concat([setup.artifactBytes, Buffer.from("x")]),
      );
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: setup.manifestPath,
            signaturePath: setup.signaturePath,
            artifactPath: setup.artifactPath,
            publicKey: setup.keys.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "checksum_mismatch",
      );
    });
  });

  test("wrong signature, wrong operator key, tampered manifest and missing files fail", () => {
    withTempDir("mars-artifacts-", (dir) => {
      const setup = setupArtifacts(dir);
      const other = makeKeys();
      // Signed by a different key.
      const badSigPath = join(dir, "bad.sig");
      writeFileSync(
        badSigPath,
        `${signManifestBytes(readFileSync(setup.manifestPath), other.privateKeyPem)}\n`,
      );
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: setup.manifestPath,
            signaturePath: badSigPath,
            artifactPath: setup.artifactPath,
            publicKey: setup.keys.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "signature_invalid",
      );
      // Signed correctly, but verified with the wrong operator public key.
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: setup.manifestPath,
            signaturePath: setup.signaturePath,
            artifactPath: setup.artifactPath,
            publicKey: other.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "signature_invalid",
      );
      // Tampered manifest invalidates the signature over exact bytes.
      const tamperedManifest = join(dir, "tampered.json");
      writeFileSync(
        tamperedManifest,
        readFileSync(setup.manifestPath, "utf8").replace("1.2.3", "1.2.4"),
      );
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: tamperedManifest,
            signaturePath: setup.signaturePath,
            artifactPath: setup.artifactPath,
            publicKey: setup.keys.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "signature_invalid",
      );
      // Missing artifact and missing signature.
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: setup.manifestPath,
            signaturePath: setup.signaturePath,
            artifactPath: join(dir, "missing"),
            publicKey: setup.keys.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "artifact_missing",
      );
      expectArtifactError(
        () =>
          verifyWorkerArtifact({
            manifestPath: setup.manifestPath,
            signaturePath: join(dir, "missing.sig"),
            artifactPath: setup.artifactPath,
            publicKey: setup.keys.publicKeyPem,
            target: "bun-linux-x64",
          }),
        "signature_invalid",
      );
      // Malformed operator key.
      expectArtifactError(
        () => parseOperatorPublicKey("not-a-key"),
        "public_key_invalid",
      );
      // Unknown target.
      const { manifest } = {
        manifest: validateWorkerManifest(
          JSON.parse(readFileSync(setup.manifestPath, "utf8")),
        ),
      };
      expectArtifactError(
        () => selectArtifact(manifest, "bun-darwin-arm64"),
        "target_invalid",
      );
    });
  });

  test("manifest schema rejects path traversal, bad hashes and unknown targets", () => {
    const base = {
      v: 1,
      name: "mars-worker",
      version: "1.0.0",
      artifacts: [
        {
          target: "bun-linux-x64",
          file: "mars-worker-linux-x64",
          sha256: "a".repeat(64),
          size: 10,
        },
      ],
    };
    expect(manifestBytes(base as never).length).toBeGreaterThan(0);
    expectArtifactError(
      () =>
        validateWorkerManifest({
          ...base,
          artifacts: [{ ...base.artifacts[0], file: "../escape" }],
        }),
      "manifest_invalid",
    );
    expectArtifactError(
      () =>
        validateWorkerManifest({
          ...base,
          artifacts: [{ ...base.artifacts[0], target: "bun-plan9-x64" }],
        }),
      "manifest_invalid",
    );
    expectArtifactError(
      () =>
        validateWorkerManifest({
          ...base,
          artifacts: [{ ...base.artifacts[0], sha256: "xyz" }],
        }),
      "manifest_invalid",
    );
    expectArtifactError(
      () =>
        validateWorkerManifest({
          ...base,
          artifacts: [
            base.artifacts[0],
            { ...base.artifacts[0], file: "other-file" },
          ],
        }),
      "manifest_invalid",
    );
    expectArtifactError(
      () => validateWorkerManifest({ ...base, v: 2 }),
      "manifest_invalid",
    );
    expectArtifactError(
      () => validateWorkerManifest({ ...base, artifacts: [] }),
      "manifest_invalid",
    );
    expect(targetFileName("bun-windows-x64")).toBe(
      "mars-worker-windows-x64.exe",
    );
    expect(targetFileName("bun-darwin-arm64")).toBe("mars-worker-darwin-arm64");
  });
});

describe("verify-worker-artifact CLI", () => {
  test("verify and select report verified artifacts and refuse bad bytes", () => {
    withTempDir("mars-verify-cli-", (dir) => {
      const setup = setupArtifacts(dir);
      const script = join(
        process.cwd(),
        "scripts",
        "verify-worker-artifact.ts",
      );
      const ok = spawnSync(
        process.execPath,
        [
          script,
          "verify",
          "--manifest",
          setup.manifestPath,
          "--signature",
          setup.signaturePath,
          "--artifact",
          setup.artifactPath,
          "--target",
          "bun-linux-x64",
          "--public-key",
          setup.keys.publicKeyBase64,
        ],
        { encoding: "utf8" },
      );
      expect(ok.status).toBe(0);
      const parsed = JSON.parse(ok.stdout.trim()) as {
        ok: boolean;
        target: string;
        sha256: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.target).toBe("bun-linux-x64");
      expect(parsed.sha256).toBe(sha256Hex(setup.artifactBytes));

      const select = spawnSync(
        process.execPath,
        [
          script,
          "select",
          "--manifest",
          setup.manifestPath,
          "--target",
          "bun-linux-x64",
        ],
        { encoding: "utf8" },
      );
      expect(select.status).toBe(0);
      expect(select.stdout.trim()).toBe("mars-worker-linux-x64");

      writeFileSync(setup.artifactPath, Buffer.from("tampered"));
      const bad = spawnSync(
        process.execPath,
        [
          script,
          "verify",
          "--manifest",
          setup.manifestPath,
          "--signature",
          setup.signaturePath,
          "--artifact",
          setup.artifactPath,
          "--target",
          "bun-linux-x64",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MARS_WORKER_PUBLIC_KEY: setup.keys.publicKeyPem,
          },
        },
      );
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain(
        "The worker artifact checksum does not match.",
      );
      expect(bad.stdout).toBe("");
    });
  });
});

describe("install-worker.sh", () => {
  test("valid local artifact installs without executing; modified or badly signed artifacts install nothing", () => {
    withTempDir("mars-install-", (dir) => {
      const setup = setupArtifacts(dir);
      const installDir = join(dir, "bin");
      const markerFile = join(dir, "executed.marker");
      // The artifact would leave a marker if anything ever ran it.
      const markerScript = `#!/usr/bin/env bash\necho ran > "${markerFile}"\n`;
      writeFileSync(setup.artifactPath, markerScript);
      chmodSync(setup.artifactPath, 0o755);
      const rebuilt = writeWorkerManifest({
        dir,
        version: "1.2.3",
        targets: ["bun-linux-x64"],
        privateKeyPem: setup.keys.privateKeyPem,
      });
      setup.manifestPath = rebuilt.manifestPath;
      setup.signaturePath = rebuilt.signaturePath;
      const installer = join(process.cwd(), "scripts", "install-worker.sh");

      // Valid install, operator key from the environment.
      const ok = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          setup.manifestPath,
          "--install-dir",
          installDir,
          "--target",
          "bun-linux-x64",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MARS_WORKER_PUBLIC_KEY: setup.keys.publicKeyBase64,
          },
        },
      );
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("Installed verified worker (bun-linux-x64)");
      expect(ok.stdout).toContain(sha256Hex(Buffer.from(markerScript)));
      const dest = join(installDir, "mars-worker");
      expect(existsSync(dest)).toBe(true);
      expect(readFileSync(dest, "utf8")).toBe(markerScript);
      expect(existsSync(markerFile)).toBe(false);

      // Modified artifact bytes fail and do not touch the install directory.
      const tamperedSource = join(dir, "tampered-artifact");
      writeFileSync(tamperedSource, "#!/bin/sh\ntampered\n");
      const tamperedInstallDir = join(dir, "bin-tampered");
      const tampered = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          setup.manifestPath,
          "--artifact",
          tamperedSource,
          "--install-dir",
          tamperedInstallDir,
          "--target",
          "bun-linux-x64",
          "--public-key",
          setup.keys.publicKeyPem,
        ],
        { encoding: "utf8" },
      );
      expect(tampered.status).toBe(1);
      expect(tampered.stderr).toContain(
        "The worker artifact checksum does not match.",
      );
      expect(existsSync(join(tamperedInstallDir, "mars-worker"))).toBe(false);
      expect(existsSync(markerFile)).toBe(false);

      // Wrong signature file fails and installs nothing.
      const other = makeKeys();
      const wrongSigPath = join(dir, "wrong.sig");
      writeFileSync(
        wrongSigPath,
        `${signManifestBytes(readFileSync(setup.manifestPath), other.privateKeyPem)}\n`,
      );
      const wrongSigInstallDir = join(dir, "bin-wrong-sig");
      const wrongSig = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          setup.manifestPath,
          "--signature",
          wrongSigPath,
          "--install-dir",
          wrongSigInstallDir,
          "--target",
          "bun-linux-x64",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MARS_WORKER_PUBLIC_KEY: setup.keys.publicKeyPem,
          },
        },
      );
      expect(wrongSig.status).toBe(1);
      expect(wrongSig.stderr).toContain(
        "The worker manifest signature is not valid.",
      );
      expect(existsSync(join(wrongSigInstallDir, "mars-worker"))).toBe(false);

      // Missing artifact fails.
      const missingInstallDir = join(dir, "bin-missing");
      const missing = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          setup.manifestPath,
          "--artifact",
          join(dir, "no-such-artifact"),
          "--install-dir",
          missingInstallDir,
          "--target",
          "bun-linux-x64",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MARS_WORKER_PUBLIC_KEY: setup.keys.publicKeyPem,
          },
        },
      );
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("The worker artifact is missing.");
      expect(existsSync(join(missingInstallDir, "mars-worker"))).toBe(false);

      // Plain HTTP URLs are refused before any download.
      const insecureInstallDir = join(dir, "bin-http");
      const insecure = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          "http://127.0.0.1:1/manifest.json",
          "--install-dir",
          insecureInstallDir,
          "--target",
          "bun-linux-x64",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            MARS_WORKER_PUBLIC_KEY: setup.keys.publicKeyPem,
          },
        },
      );
      expect(insecure.status).toBe(1);
      expect(insecure.stderr).toContain("TLS");
      expect(existsSync(join(insecureInstallDir, "mars-worker"))).toBe(false);

      // Missing operator public key is refused.
      const noKey = spawnSync(
        "bash",
        [
          installer,
          "--manifest",
          setup.manifestPath,
          "--install-dir",
          join(dir, "bin-no-key"),
          "--target",
          "bun-linux-x64",
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
      );
      expect(noKey.status).toBe(1);
      expect(noKey.stderr).toContain("MARS_WORKER_PUBLIC_KEY");
      expect(existsSync(markerFile)).toBe(false);
    });
  });
});

describe("build-worker.sh", () => {
  test("builds Linux and Windows single-file workers with a signed manifest and prints checksums", () => {
    withTempDir("mars-build-", (dir) => {
      const keys = makeKeys();
      const keyPath = join(dir, "signing-key.pem");
      writeFileSync(keyPath, keys.privateKeyPem, { mode: 0o600 });
      const dist = join(dir, "dist");
      const build = spawnSync(
        "bash",
        [join(process.cwd(), "scripts", "build-worker.sh")],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          env: {
            ...process.env,
            BUN: process.execPath,
            TARGETS: "bun-linux-x64 bun-windows-x64",
            MARS_WORKER_DIST: dist,
            MARS_WORKER_VERSION: "0.9.0-test",
            MARS_WORKER_SIGNING_KEY_FILE: keyPath,
          },
          timeout: 120_000,
        },
      );
      if (build.status !== 0) {
        throw new Error(`build failed: ${build.stderr}\n${build.stdout}`);
      }
      const linuxArtifact = join(dist, "mars-worker-linux-x64");
      const windowsArtifact = join(dist, "mars-worker-windows-x64.exe");
      expect(existsSync(linuxArtifact)).toBe(true);
      expect(existsSync(windowsArtifact)).toBe(true);
      expect(existsSync(join(dist, "manifest.json"))).toBe(true);
      expect(existsSync(join(dist, "manifest.json.sig"))).toBe(true);
      const linuxSha = spawnSync(
        process.execPath,
        [
          "-e",
          'import { createHash } from "node:crypto"; import { readFileSync } from "node:fs"; console.log(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"));',
          linuxArtifact,
        ],
        { encoding: "utf8" },
      ).stdout.trim();
      expect(build.stdout).toContain(linuxSha);
      expect(linuxSha).toMatch(/^[0-9a-f]{64}$/);

      const verifiedLinux = verifyWorkerArtifact({
        manifestPath: join(dist, "manifest.json"),
        signaturePath: join(dist, "manifest.json.sig"),
        artifactPath: linuxArtifact,
        publicKey: keys.publicKeyPem,
        target: "bun-linux-x64",
      });
      expect(verifiedLinux.artifact.file).toBe("mars-worker-linux-x64");
      expect(verifiedLinux.manifest.version).toBe("0.9.0-test");
      const verifiedWindows = verifyWorkerArtifact({
        manifestPath: join(dist, "manifest.json"),
        signaturePath: join(dist, "manifest.json.sig"),
        artifactPath: windowsArtifact,
        publicKey: keys.publicKeyBase64,
        target: "bun-windows-x64",
      });
      expect(verifiedWindows.artifact.file).toBe("mars-worker-windows-x64.exe");

      // The installer verifies the Windows artifact and names it .exe.
      const winInstallDir = join(dir, "win-bin");
      const installed = spawnSync(
        "bash",
        [
          join(process.cwd(), "scripts", "install-worker.sh"),
          "--manifest",
          join(dist, "manifest.json"),
          "--install-dir",
          winInstallDir,
          "--target",
          "bun-windows-x64",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, MARS_WORKER_PUBLIC_KEY: keys.publicKeyBase64 },
        },
      );
      expect(installed.status).toBe(0);
      expect(existsSync(join(winInstallDir, "mars-worker.exe"))).toBe(true);

      // A build without a signing key fails closed and writes no manifest.
      const unsignedDist = join(dir, "unsigned-dist");
      const unsigned = spawnSync(
        "bash",
        [join(process.cwd(), "scripts", "build-worker.sh")],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          env: {
            ...process.env,
            BUN: process.execPath,
            TARGETS: "bun-linux-x64",
            MARS_WORKER_DIST: unsignedDist,
            MARS_WORKER_SIGNING_KEY_FILE: "",
          },
          timeout: 30_000,
        },
      );
      expect(unsigned.status).toBe(1);
      expect(unsigned.stderr).toContain("MARS_WORKER_SIGNING_KEY_FILE");
      expect(existsSync(join(unsignedDist, "manifest.json"))).toBe(false);
    });
  }, 120_000);
});
