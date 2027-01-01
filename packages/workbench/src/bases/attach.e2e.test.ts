/**
 * BASES-1 two-process attach tests (B1–B3).
 *
 * A real worker CLI process (apps/cli/src/main.ts worker start ...) attaches
 * to a real HostBaseService TLS 1.3 listener on 127.0.0.1 with ephemeral
 * ports, temp worker state (MARS_WORKER_HOME) and temp host state. Prompts are
 * answered through the worker's documented stdin line protocol.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { FrameChannel } from "./framing";
import {
  HostBaseService,
  type HostJoin,
  type HostServiceEvent,
  type HostServiceOptions,
} from "./host-service";
import {
  buildJoinCommand,
  generateHostIdentity,
  hostPin,
  parseJoinKey,
} from "./pairing";
import { connectMutualTls, fetchHostCertificate } from "./transport";
import type { BasePolicy } from "./types";

const ROOT = resolve(import.meta.dir, "../../../..");
const BUN = process.execPath;

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${label}.`);
    await sleep(15);
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function countMatches(text: string, pattern: RegExp | string): number {
  if (typeof pattern === "string") return text.split(pattern).length - 1;
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  let count = 0;
  while (regex.exec(text) !== null) {
    count += 1;
    if (regex.lastIndex === 0) break;
  }
  return count;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

interface WorkerCliOptions {
  joinLine: string;
  workerHome: string;
  workDir: string;
  name?: string;
  env?: Record<string, string>;
  prefix?: string[];
}

class WorkerCli {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly workerHome: string;
  readonly label: string;
  stdout = "";
  stderr = "";
  exitCode: number | null = null;
  private readonly exitPromise: Promise<number>;

  constructor(options: WorkerCliOptions, label: string) {
    this.workerHome = options.workerHome;
    this.label = label;
    const args = [
      "apps/cli/src/main.ts",
      "worker",
      "start",
      options.joinLine,
      "--name",
      options.name ?? "E2E Base",
      "--cwd",
      options.workDir,
    ];
    const command = options.prefix
      ? [...options.prefix, BUN, ...args]
      : [BUN, ...args];
    const env: Record<string, string | undefined> = {
      ...process.env,
      MARS_WORKER_HOME: options.workerHome,
      ...(options.env ?? {}),
    };
    delete env.MARS_WORKER_ASK_LOCAL;
    if (options.env?.MARS_WORKER_ASK_LOCAL !== undefined) {
      env.MARS_WORKER_ASK_LOCAL = options.env.MARS_WORKER_ASK_LOCAL;
    }
    this.proc = Bun.spawn(command, {
      cwd: ROOT,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const pump = async (
      readable: ReadableStream<Uint8Array> | undefined,
      append: (text: string) => void,
    ): Promise<void> => {
      if (!readable) return;
      const reader = readable.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) append(decoder.decode(value, { stream: true }));
        }
      } catch {
        // Process died or stream closed.
      }
    };
    void pump(this.proc.stdout as ReadableStream<Uint8Array>, (text) => {
      this.stdout += text;
    });
    void pump(this.proc.stderr as ReadableStream<Uint8Array>, (text) => {
      this.stderr += text;
    });
    this.exitPromise = this.proc.exited.then((code) => {
      this.exitCode = typeof code === "number" ? code : 1;
      return this.exitCode;
    });
  }

  get output(): string {
    return `${this.stdout}\n${this.stderr}`;
  }

  async waitFor(
    pattern: RegExp | string,
    timeoutMs = 15_000,
    minCount = 1,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (countMatches(this.stdout, pattern) < minCount) {
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for prompt ${String(pattern)} (${minCount}) in ${this.label}. Output:\n${this.output.slice(-4_000)}`,
        );
      }
      await sleep(15);
    }
  }

  async sendLine(line: string): Promise<void> {
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number")
      throw new Error("worker stdin is not piped");
    stdin.write(`${line}\n`);
    await stdin.flush();
  }

  closeInput(): void {
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") return;
    try {
      stdin.end();
    } catch {
      // Already closed.
    }
  }

  async waitExit(timeoutMs = 15_000): Promise<number> {
    return Promise.race([
      this.exitPromise,
      new Promise<number>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `Timed out waiting for ${this.label} exit.\n${this.output}`,
              ),
            ),
          timeoutMs,
        ),
      ),
    ]);
  }

  kill(signal: "SIGKILL" | "SIGINT" | "SIGTERM" = "SIGKILL"): void {
    try {
      this.proc.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

interface HostBundle {
  host: HostBaseService;
  stateDir: string;
  workDir: string;
  join: HostJoin;
  events: HostServiceEvent[];
  policy: BasePolicy;
}

interface Ctx {
  baseDir: string;
  hosts: HostBundle[];
  clis: WorkerCli[];
  startHost(options?: {
    defaultPolicy?: BasePolicy;
    confirmSafetyPhrase?: HostServiceOptions["confirmSafetyPhrase"];
    joinTtlMs?: number;
    heartbeatIntervalMs?: number;
  }): Promise<HostBundle>;
  spawnWorker(options: WorkerCliOptions, label?: string): WorkerCli;
  stopAllHosts(): Promise<void>;
  cleanup(): Promise<void>;
}

async function makeCtx(): Promise<Ctx> {
  const baseDir = mkdtempSync(join(tmpdir(), "mars-attach-e2e-"));
  const hosts: HostBundle[] = [];
  const clis: WorkerCli[] = [];
  let counter = 0;
  const ctx: Ctx = {
    baseDir,
    hosts,
    clis,
    async startHost(options = {}) {
      counter += 1;
      const stateDir = join(baseDir, `host-${counter}`);
      const workDir = join(baseDir, `work-${counter}`);
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      const events: HostServiceEvent[] = [];
      const host = new HostBaseService({
        stateDir,
        host: "127.0.0.1",
        port: 0,
        defaultPolicy: options.defaultPolicy ?? "read_write",
        confirmSafetyPhrase: options.confirmSafetyPhrase ?? (() => true),
        onEvent: (event) => {
          events.push(event);
        },
        ...(options.heartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
          : {}),
      });
      await host.start();
      const joinInfo = host.issueJoin(
        options.joinTtlMs !== undefined ? { ttlMs: options.joinTtlMs } : {},
      );
      const bundle: HostBundle = {
        host,
        stateDir,
        workDir,
        join: joinInfo,
        events,
        policy: options.defaultPolicy ?? "read_write",
      };
      hosts.push(bundle);
      return bundle;
    },
    spawnWorker(options, label) {
      const cli = new WorkerCli(options, label ?? `worker-${clis.length + 1}`);
      clis.push(cli);
      return cli;
    },
    async stopAllHosts() {
      for (const bundle of hosts) {
        try {
          await bundle.host.stop();
        } catch {
          // Already stopped.
        }
      }
    },
    async cleanup() {
      for (const cli of clis) {
        if (cli.exitCode === null) cli.kill("SIGKILL");
      }
      await sleep(30);
      await ctx.stopAllHosts();
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
  return ctx;
}

function workerHomeFor(ctx: Ctx, name: string): string {
  return join(
    ctx.baseDir,
    `${name}-${ctx.clis.length}-${Math.random().toString(16).slice(2, 8)}`,
  );
}

interface PairOptions {
  workerHome?: string;
  answers?: {
    safety?: string | null;
    folder?: string | null;
    full?: string | null;
  };
  env?: Record<string, string>;
  name?: string;
  prefix?: string[];
}

interface Paired {
  cli: WorkerCli;
  workerHome: string;
  baseId: string;
  grantId: string | undefined;
  exitCode?: number;
}

async function pairWorker(
  ctx: Ctx,
  bundle: HostBundle,
  options: PairOptions = {},
): Promise<Paired> {
  const workerHome = options.workerHome ?? workerHomeFor(ctx, "worker");
  const cli = ctx.spawnWorker({
    joinLine: bundle.join.joinLine,
    workerHome,
    workDir: bundle.workDir,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
  });
  const safetyAnswer =
    options.answers?.safety === undefined ? "y" : options.answers.safety;
  await cli.waitFor(/Does the desktop show this same phrase/);
  if (safetyAnswer === null) cli.closeInput();
  else await cli.sendLine(safetyAnswer);
  if (safetyAnswer === null || !/^(y|yes)$/i.test(safetyAnswer.trim())) {
    const exitCode = await cli.waitExit();
    return { cli, workerHome, baseId: "", grantId: undefined, exitCode };
  }
  await cli.waitFor(/Allow access to/);
  const folderAnswer =
    options.answers?.folder === undefined ? "y" : options.answers.folder;
  if (folderAnswer === null) cli.closeInput();
  else await cli.sendLine(folderAnswer);
  if (bundle.policy === "full") {
    await cli.waitFor(/Full policy allows approved commands/);
    const fullAnswer =
      options.answers?.full === undefined ? "y" : options.answers.full;
    if (fullAnswer === null) cli.closeInput();
    else await cli.sendLine(fullAnswer);
  }
  await waitFor(
    () => bundle.host.listBases().length > 0,
    12_000,
    "host paired record",
  );
  const record = bundle.host.listBases()[0]!;
  await bundle.host.waitForBaseOnline(record.base_id, 12_000);
  await cli.waitFor("Connected to the desktop.");
  const grant = bundle.host.grantsFor(record.base_id)[0];
  return {
    cli,
    workerHome,
    baseId: record.base_id,
    grantId: grant?.grantId,
  };
}

async function setPolicyToFull(
  bundle: HostBundle,
  cli: WorkerCli,
  baseId: string,
): Promise<void> {
  const promptCount = countMatches(
    cli.stdout,
    /Full policy allows approved commands/,
  );
  const resultPromise = bundle.host.setPolicy(baseId, "full");
  await cli.waitFor(
    /Full policy allows approved commands/,
    10_000,
    promptCount + 1,
  );
  await cli.sendLine("y");
  const result = await resultPromise;
  expect(result.ok).toBe(true);
}

function collectFiles(
  root: string,
): Array<{ rel: string; path: string; content: Buffer; mode: number }> {
  const out: Array<{
    rel: string;
    path: string;
    content: Buffer;
    mode: number;
  }> = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isDirectory()) {
        walk(full);
      } else if (info.isFile()) {
        out.push({
          rel: relative(root, full).split("\\").join("/"),
          path: full,
          content: readFileSync(full),
          mode: info.mode & 0o777,
        });
      }
    }
  };
  walk(root);
  return out;
}

function workerAuditLines(workerHome: string): Array<Record<string, unknown>> {
  const path = join(workerHome, "audit.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

let unshareAvailable = false;
let bunGetuidUnderUnshare = "";

beforeAll(() => {
  const probe = spawnSync(
    "unshare",
    ["-r", BUN, "-e", "console.log(process.getuid())"],
    {
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  if (probe.status === 0 && probe.stdout.trim() === "0") {
    unshareAvailable = true;
    bunGetuidUnderUnshare = probe.stdout.trim();
  }
});

afterAll(() => {
  void bunGetuidUnderUnshare;
});

describe("BASES-1 two-process attach", () => {
  test("1. wrong pin sends nothing, exits non-zero, and leaves the join key unused", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost();
      const parsed = parseJoinKey(bundle.join.joinLine);
      let wrongPin = hostPin(generateHostIdentity().publicKey);
      while (wrongPin === parsed.pin)
        wrongPin = hostPin(generateHostIdentity().publicKey);
      const wrongLine = buildJoinCommand({
        key: parsed.key,
        host: parsed.hostPort,
        pin: wrongPin,
      });
      const home = workerHomeFor(ctx, "wrong-pin");
      const cli = ctx.spawnWorker(
        { joinLine: wrongLine, workerHome: home, workDir: bundle.workDir },
        "wrong-pin",
      );
      const exitCode = await cli.waitExit(12_000);
      expect(exitCode).not.toBe(0);
      expect(cli.output).toContain(
        "Host key does not match the pin. Nothing was shared.",
      );
      expect(bundle.host.listBases()).toHaveLength(0);
      expect(existsSync(join(home, "config.json"))).toBe(false);
      expect(
        bundle.host.auditEntries().some((entry) => entry.action === "pair"),
      ).toBe(false);

      // The host never received or burned the join key: the same line pairs now.
      const paired = await pairWorker(ctx, bundle);
      expect(bundle.host.listBases()).toHaveLength(1);
      expect(paired.baseId.length).toBeGreaterThan(0);
    } finally {
      await ctx.cleanup();
    }
  }, 60_000);

  test("2. valid pairing shows the same safety phrase on both sides; non-y refuses", async () => {
    const ctx = await makeCtx();
    try {
      let hostPhrase = "";
      const bundle = await ctx.startHost({
        confirmSafetyPhrase: (phrase) => {
          hostPhrase = phrase;
          return true;
        },
      });
      const paired = await pairWorker(ctx, bundle);
      expect(hostPhrase).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
      expect(paired.cli.stdout).toContain(`Safety phrase: ${hostPhrase}`);
      const phraseEvent = bundle.events.find(
        (
          event,
        ): event is Extract<HostServiceEvent, { type: "safety_phrase" }> =>
          event.type === "safety_phrase",
      );
      expect(phraseEvent?.phrase ?? hostPhrase).toBe(hostPhrase);
      expect(bundle.host.getBase(paired.baseId)).not.toBeNull();

      // Anything other than y/yes stops pairing and tells the user to revoke.
      const deniedBundle = await ctx.startHost();
      const denied = await pairWorker(ctx, deniedBundle, {
        answers: { safety: "n" },
      });
      expect(denied.exitCode).not.toBe(0);
      expect(denied.cli.output).toContain(
        "The safety phrases do not match. Stop and revoke the Base on the desktop.",
      );
      expect(deniedBundle.host.listBases()).toHaveLength(0);
      expect(
        deniedBundle.events.some((event) => event.type === "pairing_denied"),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  }, 60_000);

  test("3. folder consent denies without y/yes or on EOF and grants with y", async () => {
    const ctx = await makeCtx();
    try {
      // "ok" is not y/yes: no grant.
      const denyBundle = await ctx.startHost();
      const denied = await pairWorker(ctx, denyBundle, {
        answers: { folder: "ok" },
      });
      expect(denyBundle.host.grantsFor(denied.baseId)).toHaveLength(0);
      expect(deniedBundleGrantFolders(denyBundle, denied.baseId)).toEqual([]);
      denied.cli.kill("SIGTERM");
      await denied.cli.waitExit(5_000);

      // EOF (no answer) denies as well.
      const eofBundle = await ctx.startHost();
      const eof = await pairWorker(ctx, eofBundle, {
        answers: { folder: null },
      });
      expect(eofBundle.host.grantsFor(eof.baseId)).toHaveLength(0);

      // y grants the current folder only, with mode rw.
      const okBundle = await ctx.startHost();
      const ok = await pairWorker(ctx, okBundle);
      const grants = okBundle.host.grantsFor(ok.baseId);
      expect(grants).toHaveLength(1);
      expect(grants[0]?.path).toBe(okBundle.workDir);
      expect(grants[0]?.mode).toBe("rw");
      expect(join(ok.workerHome, "config.json")).toBeTruthy();
      const config = readJson(join(ok.workerHome, "config.json")) as {
        grants: Array<{ path: string; mode: string }>;
      };
      expect(config.grants).toHaveLength(1);
      expect(config.grants[0]?.path).toBe(okBundle.workDir);
    } finally {
      await ctx.cleanup();
    }
  }, 90_000);

  test("4. read, write, diff and tree hash work; escapes and bad hashes change nothing", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost();
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const grantId = paired.grantId!;
      expect(grantId).toBeTruthy();

      const initialTree = await host.treeHash(baseId);
      expect(initialTree).toMatch(/^[0-9a-f]{64}$/);

      const create = await host.write(
        baseId,
        grantId,
        "hello.txt",
        "hello world\n",
        {
          mode: "create",
        },
      );
      expect(create.bytes).toBe(12);
      expect(create.sha256).toBe(sha256Hex("hello world\n"));
      expect(create.treeHash).toMatch(/^[0-9a-f]{64}$/);

      const read = await host.read(baseId, grantId, "hello.txt");
      expect(read.text).toBe("hello world\n");
      expect(read.sha256).toBe(sha256Hex("hello world\n"));
      expect(read.sha256).toBe(create.sha256);

      const treeAfter = await host.treeHash(baseId);
      expect(treeAfter).not.toBe(initialTree);

      const diff = await host.diff(baseId);
      const added = diff.files.find(
        (file) => file.path === join(bundle.workDir, "hello.txt"),
      );
      expect(added?.status).toBe("added");

      // Replace requires and verifies expected_sha256.
      const replaced = await host.write(
        baseId,
        grantId,
        "hello.txt",
        "hello again\n",
        {
          mode: "replace",
          expectedSha256: read.sha256,
        },
      );
      expect(replaced.changed).toBe(true);
      expect((await host.read(baseId, grantId, "hello.txt")).text).toBe(
        "hello again\n",
      );

      // Bad expected_sha256 changes nothing.
      await expect(
        host.write(baseId, grantId, "hello.txt", "should not land\n", {
          mode: "replace",
          expectedSha256: "0".repeat(64),
        }),
      ).rejects.toThrow("The file changed since it was read.");
      expect((await host.read(baseId, grantId, "hello.txt")).text).toBe(
        "hello again\n",
      );

      // .. escapes are refused and never touch files outside the grant.
      const outside = join(ctx.baseDir, "outside.txt");
      writeFileSync(outside, "outside secret\n");
      await expect(
        host.read(baseId, grantId, "../outside.txt"),
      ).rejects.toThrow();
      await expect(
        host.write(baseId, grantId, "../outside.txt", "changed\n", {
          mode: "replace",
          expectedSha256: sha256Hex("outside secret\n"),
        }),
      ).rejects.toThrow();
      expect(readFileSync(outside, "utf8")).toBe("outside secret\n");

      // Symlink escapes are refused for read and write.
      symlinkSync(outside, join(bundle.workDir, "escape-link.txt"));
      await expect(
        host.read(baseId, grantId, "escape-link.txt"),
      ).rejects.toThrow("Symlinks are not allowed in Base paths.");
      await expect(
        host.write(baseId, grantId, "escape-link.txt", "changed\n", {
          mode: "replace",
          expectedSha256: sha256Hex("changed\n"),
        }),
      ).rejects.toThrow("Symlinks are not allowed in Base paths.");
      expect(readFileSync(outside, "utf8")).toBe("outside secret\n");

      // The worker file API is capped at 256 KiB per file (stricter than the
      // 1 GiB transport cap; see BASES_PROTOCOL.md section 6 resolution).
      const oversized = "a".repeat(256 * 1024 + 1);
      await expect(
        host.write(baseId, grantId, "too-big.txt", oversized, {
          mode: "create",
        }),
      ).rejects.toThrow("256 KiB limit");
      expect(existsSync(join(bundle.workDir, "too-big.txt"))).toBe(false);
      writeFileSync(join(bundle.workDir, "too-big-existing.txt"), oversized);
      await expect(
        host.read(baseId, grantId, "too-big-existing.txt"),
      ).rejects.toThrow("256 KiB limit");
    } finally {
      await ctx.cleanup();
    }
  }, 60_000);

  test("5. worker enforces read_only, read_write and full policy; full still needs approval", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost({ defaultPolicy: "read_only" });
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const grantId = paired.grantId!;

      // read_only allows reads but refuses writes and commands.
      expect(
        (await host.read(baseId, grantId, "missing.txt").catch(() => null)) ===
          null,
      ).toBe(true);
      await expect(
        host.write(baseId, grantId, "ro.txt", "nope\n", { mode: "create" }),
      ).rejects.toThrow();
      expect(existsSync(join(bundle.workDir, "ro.txt"))).toBe(false);
      const markerRo = join(bundle.workDir, "ro-marker");
      const roExec = await host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(markerRo)}, "ran")`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => true },
      );
      expect(roExec.ok).toBe(false);
      expect(existsSync(markerRo)).toBe(false);

      // read_write allows writes but still refuses commands.
      const toRw = await host.setPolicy(baseId, "read_write");
      expect(toRw.ok).toBe(true);
      const rwWrite = await host.write(baseId, grantId, "rw.txt", "ok\n", {
        mode: "create",
      });
      expect(rwWrite.bytes).toBe(3);
      expect((await host.read(baseId, grantId, "rw.txt")).text).toBe("ok\n");
      const markerRw = join(bundle.workDir, "rw-marker");
      const rwExec = await host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(markerRw)}, "ran")`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => true },
      );
      expect(rwExec.ok).toBe(false);
      expect(existsSync(markerRw)).toBe(false);

      // full allows approved commands, with local consent and per-command approval.
      await setPolicyToFull(bundle, paired.cli, baseId);
      await paired.cli.waitFor("no OS isolation");
      const markerFull = join(bundle.workDir, "full-marker");
      const denied = await host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(markerFull)}, "ran")`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => false },
      );
      expect(denied.ok).toBe(false);
      expect(existsSync(markerFull)).toBe(false);
      const allowed = await host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(markerFull)}, "ran")`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => true },
      );
      expect(allowed.ok).toBe(true);
      expect(existsSync(markerFull)).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  }, 90_000);

  test("6. execute needs approval, runs once, burns its token and refuses reuse or mismatch", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost({ defaultPolicy: "full" });
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const grantId = paired.grantId!;
      const workDir = bundle.workDir;

      const countFile = join(workDir, "runs.txt");
      const argv = [
        BUN,
        "-e",
        `require("fs").appendFileSync(${JSON.stringify(countFile)}, "x")`,
      ];

      // Approval callback sees the approval card fields; no callback denies.
      const seen: { card: Record<string, unknown> | null } = { card: null };
      const noCallback = await host.execute(baseId, { argv, cwd: workDir });
      expect(noCallback.ok).toBe(false);
      expect(existsSync(countFile)).toBe(false);
      const result1 = await host.execute(
        baseId,
        { argv, cwd: workDir },
        {
          approve: (card) => {
            seen.card = card as unknown as Record<string, unknown>;
            return true;
          },
        },
      );
      expect(result1.ok).toBe(true);
      if (result1.ok) expect(result1.exit_code).toBe(0);
      expect(existsSync(countFile)).toBe(true);
      expect(readFileSync(countFile, "utf8")).toBe("x");
      expect(seen.card?.argv).toEqual(argv);
      expect(seen.card?.cwd).toBe(workDir);
      expect(seen.card?.base_name).toBe("E2E Base");
      expect(seen.card?.policy).toBe("full");
      expect(seen.card?.timeout_secs).toBe(120);
      expect(seen.card?.output_cap).toBe(1024 * 1024);
      expect(seen.card?.no_os_isolation).toBe(true);

      // Inspect the real session channel to replay the approval and tamper a hash.
      const conn = (
        host as unknown as {
          connections: Map<string, { channel: FrameChannel }>;
        }
      ).connections.get(baseId);
      expect(conn).toBeDefined();
      const channel = conn!.channel;
      const originalSend = channel.sendControl.bind(channel);
      let capturedApproval: Record<string, unknown> | null = null;
      let forceMismatch = false;
      let swallowDeniedFor: string | null = null;
      (
        channel as unknown as {
          sendControl: (input: Record<string, unknown>) => number;
        }
      ).sendControl = (input: Record<string, unknown>) => {
        if (input.type === "exec_approval") {
          if (!capturedApproval) capturedApproval = { ...input };
          if (forceMismatch) {
            forceMismatch = false;
            return originalSend({
              ...input,
              request_hash: "0".repeat(64),
            } as never);
          }
        }
        if (
          swallowDeniedFor &&
          input.type === "exec_denied" &&
          input.req_id === swallowDeniedFor
        ) {
          return 0;
        }
        return originalSend(input as never);
      };

      // Normal execute captures its approval frame; command runs once.
      const result2 = await host.execute(
        baseId,
        { argv, cwd: workDir },
        { approve: () => true },
      );
      expect(result2.ok).toBe(true);
      expect(readFileSync(countFile, "utf8")).toBe("xx");
      expect(capturedApproval).not.toBeNull();
      const approval = capturedApproval!;
      const reqId = approval.req_id as string;
      const reqHash = approval.request_hash as string;
      const approvalToken = approval.approval_token as string;
      expect(reqId.length).toBeGreaterThan(0);
      expect(reqHash).toMatch(/^[0-9a-f]{64}$/);
      expect(approvalToken.length).toBeGreaterThanOrEqual(16);

      // Tampered request hash: the worker refuses and does not run the command.
      const mismatchFile = join(workDir, "mismatch.txt");
      const mismatchArgv = [
        BUN,
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(mismatchFile)}, "ran")`,
      ];
      forceMismatch = true;
      const mismatched = await host.execute(
        baseId,
        { argv: mismatchArgv, cwd: workDir },
        { approve: () => true },
      );
      expect(mismatched.ok).toBe(false);
      expect(existsSync(mismatchFile)).toBe(false);
      expect(
        host.auditEntries().some((entry) => entry.action === "exec_denied"),
      ).toBe(true);

      // Re-send the exact original request and replay the burned approval token.
      swallowDeniedFor = reqId;
      channel.sendControl({
        type: "exec_request",
        req_id: reqId,
        grant_id: grantId,
        argv,
        cwd: workDir,
        purpose: `Run ${argv[0]}`,
      });
      try {
        await waitFor(
          () =>
            workerAuditLines(paired.workerHome).filter(
              (line) =>
                line.action === "exec_request" && line.request_hash === reqHash,
            ).length >= 2,
          8_000,
          "worker pending request for token replay",
        );
      } catch (error) {
        throw new Error(
          `${String(error)}\nworker audit: ${JSON.stringify(workerAuditLines(paired.workerHome).slice(-12))}\nworker output: ${paired.cli.output.slice(-2000)}`,
        );
      }
      originalSend(approval as never);
      await waitFor(
        () =>
          workerAuditLines(paired.workerHome).some(
            (line) =>
              line.action === "exec_approval" &&
              line.request_hash === reqHash &&
              String(line.detail).includes("approval_already_used"),
          ),
        8_000,
        "approval_already_used audit record",
      );
      expect(readFileSync(countFile, "utf8")).toBe("xx");
      swallowDeniedFor = null;

      // Per-command "Ask on this computer" (opt-in) allows and denies locally.
      const askBundle = await ctx.startHost({ defaultPolicy: "full" });
      const askPaired = await pairWorker(ctx, askBundle, {
        env: { MARS_WORKER_ASK_LOCAL: "1" },
      });
      const askFile = join(askBundle.workDir, "ask.txt");
      const askArgv = [
        BUN,
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(askFile)}, "ran")`,
      ];
      const askDeniedPromise = askBundle.host.execute(
        askPaired.baseId,
        { argv: askArgv, cwd: askBundle.workDir },
        { approve: () => true },
      );
      await askPaired.cli.waitFor(
        /Allow this command on this computer\?/,
        10_000,
        1,
      );
      await askPaired.cli.sendLine("n");
      const askDenied = await askDeniedPromise;
      expect(askDenied.ok).toBe(false);
      expect(existsSync(askFile)).toBe(false);
      const askAllowedPromise = askBundle.host.execute(
        askPaired.baseId,
        { argv: askArgv, cwd: askBundle.workDir },
        { approve: () => true },
      );
      await askPaired.cli.waitFor(
        /Allow this command on this computer\?/,
        10_000,
        2,
      );
      await askPaired.cli.sendLine("y");
      const askAllowed = await askAllowedPromise;
      expect(askAllowed.ok).toBe(true);
      expect(existsSync(askFile)).toBe(true);

      // Cancel during an open local-consent prompt: answering y later must not
      // spawn the command.
      const askConn = (
        askBundle.host as unknown as {
          connections: Map<
            string,
            {
              channel: {
                sendControl: (input: Record<string, unknown>) => number;
              };
            }
          >;
        }
      ).connections.get(askPaired.baseId);
      expect(askConn).toBeDefined();
      const askChannel = askConn!.channel;
      const originalAskSend = askChannel.sendControl.bind(askChannel);
      let cancelledReqId = "";
      (
        askChannel as unknown as {
          sendControl: (input: Record<string, unknown>) => number;
        }
      ).sendControl = (input: Record<string, unknown>) => {
        if (input.type === "exec_request" && typeof input.req_id === "string") {
          cancelledReqId = input.req_id;
        }
        return originalAskSend(input as never);
      };
      const cancelFile = join(askBundle.workDir, "ask-cancel.txt");
      const cancelArgv = [
        BUN,
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(cancelFile)}, "ran")`,
      ];
      const cancelPromise = askBundle.host.execute(
        askPaired.baseId,
        { argv: cancelArgv, cwd: askBundle.workDir },
        { approve: () => true },
      );
      await askPaired.cli.waitFor(
        /Allow this command on this computer\?/,
        10_000,
        3,
      );
      expect(cancelledReqId.length).toBeGreaterThan(0);
      askBundle.host.cancelJob(askPaired.baseId, cancelledReqId);
      await askPaired.cli.sendLine("y");
      const cancelResult = await cancelPromise;
      expect(cancelResult.ok).toBe(false);
      await sleep(150);
      expect(existsSync(cancelFile)).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  }, 120_000);

  test("7. stop everything cancels running and pending work; local stop/SIGINT always wins", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost({ defaultPolicy: "full" });
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const pidFile = join(bundle.workDir, "sleep.pid");
      const running = host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => true },
      );
      await waitFor(
        () => existsSync(pidFile),
        8_000,
        "running command pid file",
      );
      const childPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isInteger(childPid)).toBe(true);
      expect(isAlive(childPid)).toBe(true);

      // A second request waiting for host approval must be cancelled too.
      const pending = host.execute(
        baseId,
        {
          argv: [BUN, "-e", "setTimeout(() => {}, 30000)"],
          cwd: bundle.workDir,
        },
        { approve: () => new Promise<boolean>(() => {}) },
      );
      await sleep(80);
      await host.stopAll(baseId);
      const [runningResult, pendingResult] = await Promise.all([
        running,
        pending,
      ]);
      expect(runningResult.ok).toBe(false);
      expect(pendingResult.ok).toBe(false);
      const exitCode = await paired.cli.waitExit(8_000);
      expect(exitCode).toBe(0);
      expect(paired.cli.stdout).toContain("Stopped by the desktop.");
      await waitFor(
        () => !isAlive(childPid),
        5_000,
        "running command to be killed",
      );
      expect(host.getStatus(baseId)?.online ?? false).toBe(false);
      expect(
        host.auditEntries().some((entry) => entry.action === "stop_all"),
      ).toBe(true);
      expect(
        workerAuditLines(paired.workerHome).some(
          (line) => line.action === "stop_all",
        ),
      ).toBe(true);

      // Ctrl-C / SIGINT and `mars worker stop` stop locally and immediately.
      const sigBundle = await ctx.startHost();
      const sigPaired = await pairWorker(ctx, sigBundle);
      sigPaired.cli.kill("SIGINT");
      expect(await sigPaired.cli.waitExit(8_000)).toBe(0);
      await sigBundle.host.waitForBaseOffline(sigPaired.baseId, 5_000);
      expect(sigBundle.host.getStatus(sigPaired.baseId)?.online).toBe(false);
      expect(existsSync(join(sigPaired.workerHome, "runtime.json"))).toBe(
        false,
      );

      const stopBundle = await ctx.startHost();
      const stopPaired = await pairWorker(ctx, stopBundle);
      const stopCommand = spawnSync(
        BUN,
        ["apps/cli/src/main.ts", "worker", "stop"],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: { ...process.env, MARS_WORKER_HOME: stopPaired.workerHome },
          timeout: 15_000,
        },
      );
      expect(stopCommand.status).toBe(0);
      expect(stopCommand.stdout).toContain("Stopped worker.");
      expect(await stopPaired.cli.waitExit(8_000)).toBe(0);
      await stopBundle.host.waitForBaseOffline(stopPaired.baseId, 5_000);
      expect(stopBundle.host.getStatus(stopPaired.baseId)?.online).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  }, 120_000);

  test("8. revoke closes the live channel at once and rejects the old client certificate", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost();
      const paired = await pairWorker(ctx, bundle);
      const baseId = paired.baseId;
      const status = bundle.host.getStatus(baseId);
      expect(status?.online).toBe(true);
      const keyPath = join(paired.workerHome, "keys", `${baseId}.key`);
      const certPath = join(paired.workerHome, "keys", `${baseId}.cert`);
      const oldClientKey = readFileSync(keyPath, "utf8");
      const oldClientCert = readFileSync(certPath, "utf8");
      const hostCertPem = await fetchHostCertificate({
        host: "127.0.0.1",
        port: bundle.host.port,
      });
      const hostPublicKey = bundle.host.hostPublicKey;

      await bundle.host.revoke(baseId);
      expect(bundle.host.listBases()).toHaveLength(0);
      expect(bundle.host.getStatus(baseId)).toBeNull();
      const exitCode = await paired.cli.waitExit(8_000);
      expect(exitCode).toBe(0);
      expect(paired.cli.stdout).toContain(
        "This Base was revoked. Pair it again with a new join line.",
      );
      expect(existsSync(join(paired.workerHome, "config.json"))).toBe(false);
      expect(existsSync(keyPath)).toBe(false);
      expect(existsSync(certPath)).toBe(false);

      // The old client certificate is rejected at the TLS handshake boundary:
      // the host closes the socket before any session hello or frame.
      let oldClosed = false;
      let oldSocket: Awaited<ReturnType<typeof connectMutualTls>> | null = null;
      try {
        oldSocket = await connectMutualTls({
          host: "127.0.0.1",
          port: bundle.host.port,
          hostCertPem,
          hostPublicKey,
          clientCertPem: oldClientCert,
          clientKeyPem: oldClientKey,
        });
      } catch {
        oldClosed = true;
      }
      if (oldSocket) {
        const sock = oldSocket.socket;
        sock.once("close", () => {
          oldClosed = true;
        });
        sock.once("error", () => {
          oldClosed = true;
        });
        await waitFor(
          () => oldClosed || sock.destroyed,
          2_000,
          "revoked client socket close",
        );
        try {
          sock.destroy();
        } catch {
          // Already closed.
        }
      }
      expect(oldClosed).toBe(true);
      expect(bundle.host.listBases()).toHaveLength(0);
      expect(
        bundle.host.auditEntries().some((entry) => entry.action === "revoke"),
      ).toBe(true);
      expect(
        bundle.host
          .auditEntries()
          .some(
            (entry) =>
              entry.action === "tls_reject" &&
              String(entry.detail).includes("client_cert"),
          ),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  }, 60_000);

  test("reconnect after a dropped socket uses a fresh session and never retries a lost start", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost({ defaultPolicy: "full" });
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const startsFile = join(bundle.workDir, "starts.txt");
      const pidFile = join(bundle.workDir, "lost.pid");
      const session1 = host.getStatus(baseId)?.session_id;
      expect(session1).toBeTruthy();
      const lost = host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `require("fs").appendFileSync(${JSON.stringify(startsFile)}, "start\\n"); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
          ],
          cwd: bundle.workDir,
        },
        { approve: () => true },
      );
      await waitFor(() => existsSync(startsFile), 8_000, "lost command start");
      const childPid = Number(readFileSync(pidFile, "utf8"));
      expect(isAlive(childPid)).toBe(true);
      const beforeReconnect = countMatches(
        paired.cli.stdout,
        "Connected to the desktop.",
      );

      host.dropConnection(baseId);
      await host.waitForBaseOffline(baseId, 3_000);
      expect(host.getStatus(baseId)?.online).toBe(false);
      const lostResult = await lost;
      expect(lostResult.ok).toBe(false);
      await waitFor(
        () => !isAlive(childPid),
        6_000,
        "lost command to be cancelled",
      );

      await paired.cli.waitFor(
        "Connected to the desktop.",
        12_000,
        beforeReconnect + 1,
      );
      await host.waitForBaseOnline(baseId, 12_000);
      const session2 = host.getStatus(baseId)?.session_id;
      expect(session2).toBeTruthy();
      expect(session2).not.toBe(session1);
      await sleep(300);
      expect(readFileSync(startsFile, "utf8")).toBe("start\n");
      // New requests work on the fresh session.
      const after = await host.write(
        baseId,
        paired.grantId!,
        "after.txt",
        "ok\n",
        {
          mode: "create",
        },
      );
      expect(after.bytes).toBe(3);
    } finally {
      await ctx.cleanup();
    }
  }, 90_000);

  test("9. killed worker is offline; restart reconnects with a fresh session", async () => {
    const ctx = await makeCtx();
    try {
      const bundle = await ctx.startHost();
      const paired = await pairWorker(ctx, bundle);
      const baseId = paired.baseId;
      const session1 = bundle.host.getStatus(baseId)?.session_id;
      expect(session1).toBeTruthy();
      paired.cli.kill("SIGKILL");
      await paired.cli.waitExit(8_000);
      await bundle.host.waitForBaseOffline(baseId, 5_000);
      const offline = bundle.host.getStatus(baseId);
      expect(offline?.online).toBe(false);
      expect(offline?.session_id ?? null).toBeNull();
      await expect(
        bundle.host
          .read(baseId, paired.grantId!, "hello.txt")
          .catch((error) => {
            throw error;
          }),
      ).rejects.toThrow();

      // Restart with the same saved worker state and original join line: resume mTLS.
      const restarted = ctx.spawnWorker(
        {
          joinLine: bundle.join.joinLine,
          workerHome: paired.workerHome,
          workDir: bundle.workDir,
        },
        "restarted-worker",
      );
      await restarted.waitFor("Connected to the desktop.", 12_000);
      await bundle.host.waitForBaseOnline(baseId, 12_000);
      const session2 = bundle.host.getStatus(baseId)?.session_id;
      expect(session2).toBeTruthy();
      expect(session2).not.toBe(session1);
      const write = await bundle.host.write(
        baseId,
        paired.grantId!,
        "fresh.txt",
        "fresh\n",
        {
          mode: "create",
        },
      );
      expect(write.bytes).toBe(6);
    } finally {
      await ctx.cleanup();
    }
  }, 90_000);

  test("10. join-key reuse fails, expired join keys fail, elevated full policy is refused", async () => {
    const ctx = await makeCtx();
    try {
      // Reuse: pair once, stop, then try the same join line with fresh state.
      const bundle = await ctx.startHost();
      const paired = await pairWorker(ctx, bundle);
      paired.cli.kill("SIGTERM");
      expect(await paired.cli.waitExit(8_000)).toBe(0);
      await bundle.host.waitForBaseOffline(paired.baseId, 5_000);
      const reuseHome = workerHomeFor(ctx, "reuse");
      const reuse = ctx.spawnWorker(
        {
          joinLine: bundle.join.joinLine,
          workerHome: reuseHome,
          workDir: bundle.workDir,
        },
        "reuse-worker",
      );
      expect(await reuse.waitExit(12_000)).not.toBe(0);
      expect(reuse.output).toContain("This join key was already used.");
      expect(bundle.host.listBases()).toHaveLength(1);
      expect(existsSync(join(reuseHome, "config.json"))).toBe(false);

      // Expired join key.
      const expiredBundle = await ctx.startHost({ joinTtlMs: 40 });
      await sleep(120);
      const expiredHome = workerHomeFor(ctx, "expired");
      const expired = ctx.spawnWorker(
        {
          joinLine: expiredBundle.join.joinLine,
          workerHome: expiredHome,
          workDir: expiredBundle.workDir,
        },
        "expired-worker",
      );
      expect(await expired.waitExit(12_000)).not.toBe(0);
      expect(expired.output).toContain("This join key has expired.");
      expect(expiredBundle.host.listBases()).toHaveLength(0);
      expect(existsSync(join(expiredHome, "config.json"))).toBe(false);

      // Elevated full policy is refused at the Base.
      expect(unshareAvailable).toBe(true);
      const elevatedBundle = await ctx.startHost({ defaultPolicy: "full" });
      const elevatedHome = workerHomeFor(ctx, "elevated");
      const elevatedCli = ctx.spawnWorker(
        {
          joinLine: elevatedBundle.join.joinLine,
          workerHome: elevatedHome,
          workDir: elevatedBundle.workDir,
          prefix: ["unshare", "-r"],
        },
        "elevated-worker",
      );
      await elevatedCli.waitFor(/Does the desktop show this same phrase/);
      await elevatedCli.sendLine("y");
      await elevatedCli.waitFor(/Allow access to/);
      await elevatedCli.sendLine("y");
      const elevatedExit = await elevatedCli.waitExit(12_000);
      expect(elevatedExit).not.toBe(0);
      expect(elevatedCli.output).toContain(
        "The full policy is not allowed when the worker runs as root or Administrator.",
      );
      expect(elevatedCli.stdout).toContain(
        "Refusing full policy: the worker is running as root or Administrator.",
      );
      expect(elevatedBundle.host.listBases()).toHaveLength(0);
      expect(existsSync(join(elevatedHome, "config.json"))).toBe(false);

      // Resume of an existing full-policy config while elevated is refused too.
      const resumeBundle = await ctx.startHost({ defaultPolicy: "full" });
      const normal = await pairWorker(ctx, resumeBundle);
      normal.cli.kill("SIGTERM");
      expect(await normal.cli.waitExit(8_000)).toBe(0);
      await resumeBundle.host.waitForBaseOffline(normal.baseId, 5_000);
      const resumeCli = ctx.spawnWorker(
        {
          joinLine: resumeBundle.join.joinLine,
          workerHome: normal.workerHome,
          workDir: resumeBundle.workDir,
          prefix: ["unshare", "-r"],
        },
        "elevated-resume-worker",
      );
      const resumeExit = await resumeCli.waitExit(12_000);
      expect(resumeExit).not.toBe(0);
      expect(resumeCli.output).toContain(
        "The full policy is not allowed when the worker runs as root or Administrator.",
      );
      expect(resumeCli.stdout).toContain(
        "Refusing full policy: the worker is running as root or Administrator.",
      );
      expect(
        workerAuditLines(normal.workerHome).some(
          (line) =>
            line.action === "session" &&
            line.decision === "denied" &&
            String(line.detail).includes("full policy while elevated"),
        ),
      ).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  }, 120_000);

  test("11. join keys, client keys, session keys and env values never leak", async () => {
    const ctx = await makeCtx();
    try {
      const envSecret = "MARS_E2E_ENV_SECRET_9f3a7c1d";
      const bundle = await ctx.startHost({ defaultPolicy: "full" });
      const paired = await pairWorker(ctx, bundle);
      const { host } = bundle;
      const baseId = paired.baseId;
      const sessionKey = (
        host as unknown as {
          connections: Map<
            string,
            { channel: { session?: { sessionKey: string } | null } }
          >;
        }
      ).connections.get(baseId)?.channel.session?.sessionKey;
      expect(sessionKey).toBeTruthy();
      expect(sessionKey!.length).toBeGreaterThanOrEqual(40);

      const envSeen: { card: { env_diff?: Record<string, string> } | null } = {
        card: null,
      };
      const result = await host.execute(
        baseId,
        {
          argv: [
            BUN,
            "-e",
            `process.stdout.write(String((process.env.SECRET_TOKEN ?? "").length) + ":" + (process.env.PUBLIC_FLAG ?? ""))`,
          ],
          cwd: bundle.workDir,
          envDiff: { SECRET_TOKEN: envSecret, PUBLIC_FLAG: "visible" },
        },
        {
          approve: (card) => {
            envSeen.card = card as unknown as {
              env_diff?: Record<string, string>;
            };
            return true;
          },
        },
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.stdout).toBe(`${envSecret.length}:visible`);
      expect(envSeen.card?.env_diff?.SECRET_TOKEN).toBe("[masked]");
      expect(envSeen.card?.env_diff?.PUBLIC_FLAG).toBe("visible");

      const clientKey = readFileSync(
        join(paired.workerHome, "keys", `${baseId}.key`),
        "utf8",
      );
      const identityFile = readJson(
        join(paired.workerHome, "keys", "worker-identity.json"),
      ) as { privateKey: string };
      const secrets: Array<{ name: string; value: string }> = [
        { name: "join key", value: bundle.join.key },
        { name: "client private key", value: clientKey },
        { name: "worker identity private key", value: identityFile.privateKey },
        { name: "session key", value: sessionKey! },
        { name: "env value", value: envSecret },
      ];
      // Sanity: secrets are real strings worth scanning for.
      for (const secret of secrets)
        expect(secret.value.length).toBeGreaterThan(16);

      // Worker CLI stdout/stderr.
      for (const secret of secrets) {
        expect(paired.cli.stdout).not.toContain(secret.value);
        expect(paired.cli.stderr).not.toContain(secret.value);
      }
      // Host audit (memory and disk) and events.
      const hostAudit = JSON.stringify(host.auditEntries());
      const hostAuditDisk = readFileSync(
        join(bundle.stateDir, "audit.jsonl"),
        "utf8",
      );
      const hostEvents = JSON.stringify(bundle.events);
      for (const secret of secrets) {
        expect(hostAudit).not.toContain(secret.value);
        expect(hostAuditDisk).not.toContain(secret.value);
        expect(hostEvents).not.toContain(secret.value);
      }
      // Host state files (host identity file is a designated private key store;
      // these listed secrets must still never be in any host state file).
      for (const file of collectFiles(bundle.stateDir)) {
        const text = file.content.toString("utf8");
        for (const secret of secrets) {
          expect(
            text,
            `${file.rel} must not contain ${secret.name}`,
          ).not.toContain(secret.value);
        }
      }
      // Worker state files: designated key files hold their own private key
      // with 0600 permissions; every listed secret must be absent everywhere
      // else, and the designated key files themselves must not hold the join
      // key, session key or env value.
      const workerFiles = collectFiles(paired.workerHome);
      const designatedClientKey = `keys/${baseId}.key`;
      const designatedIdentityKey = "keys/worker-identity.json";
      const clientKeyFile = workerFiles.find(
        (file) => file.rel === designatedClientKey,
      );
      expect(clientKeyFile).toBeDefined();
      expect(clientKeyFile?.mode).toBe(0o600);
      expect(existsSync(join(paired.workerHome, "keys"))).toBe(true);
      expect(statSync(join(paired.workerHome, "keys")).mode & 0o777).toBe(
        0o700,
      );
      const configFile = workerFiles.find((file) => file.rel === "config.json");
      expect(configFile?.mode).toBe(0o600);
      for (const file of workerFiles) {
        const text = file.content.toString("utf8");
        const isDesignated =
          file.rel === designatedClientKey ||
          file.rel === designatedIdentityKey;
        for (const secret of secrets) {
          if (
            isDesignated &&
            ((secret.name === "client private key" &&
              file.rel === designatedClientKey) ||
              (secret.name === "worker identity private key" &&
                file.rel === designatedIdentityKey))
          ) {
            continue;
          }
          expect(
            text,
            `${file.rel} must not contain ${secret.name}`,
          ).not.toContain(secret.value);
        }
      }
      expect(workerAuditLines(paired.workerHome).length).toBeGreaterThan(0);

      // Stop and re-scan the final stdout/stderr and remaining state.
      paired.cli.kill("SIGTERM");
      expect(await paired.cli.waitExit(8_000)).toBe(0);
      for (const secret of secrets) {
        expect(paired.cli.stdout).not.toContain(secret.value);
        expect(paired.cli.stderr).not.toContain(secret.value);
      }
    } finally {
      await ctx.cleanup();
    }
  }, 90_000);

  test("12. existing offline conformance suite still passes unchanged", () => {
    const result = spawnSync(
      BUN,
      ["test", "packages/workbench/src/bases/conformance.test.ts"],
      { cwd: ROOT, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("0 fail");
  }, 90_000);
});

function deniedBundleGrantFolders(
  bundle: HostBundle,
  baseId: string,
): string[] {
  const record = bundle.host.getBase(baseId);
  return (record?.folders ?? []).map((folder) => folder.path);
}
