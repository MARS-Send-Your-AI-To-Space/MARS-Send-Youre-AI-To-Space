import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approve,
  buildApprovalCard,
  createBaseSession,
  type ExecRequest,
  executeApproved,
  LOCAL_USER,
  maskEnvDiff,
  requestApproval,
  setLocalConsent,
} from "./execute";
import { generateHostIdentity } from "./pairing";
import {
  createProcessRunner,
  MAX_STDIN_BYTES,
  OUTPUT_TRUNCATED_MARKER,
} from "./process-runner";
import type { PairedBaseRecord } from "./types";

const BUN = process.execPath;

async function runScript(
  script: string,
  options: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    env?: Record<string, string>;
    stdin?: string;
    signal?: AbortSignal;
    killGraceMs?: number;
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  } = {},
) {
  const runner = createProcessRunner(
    options.killGraceMs !== undefined
      ? { killGraceMs: options.killGraceMs }
      : {},
  );
  return runner({
    command: "bun -e",
    argv: [BUN, "-e", script],
    cwd: tmpdir(),
    timeoutMs: options.timeoutMs ?? 10_000,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024,
    env: options.env ?? {},
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onOutput !== undefined ? { onOutput: options.onOutput } : {}),
  });
}

describe("process runner", () => {
  test("spawns an exact argv without a shell and captures stdout, stderr and exit code", async () => {
    const runner = createProcessRunner();
    const direct = await runner({
      command: "bun -e",
      argv: [
        BUN,
        "-e",
        "console.log('ok'); console.error('err'); process.exit(3);",
      ],
      cwd: tmpdir(),
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
      env: {},
    });
    expect(direct.exitCode).toBe(3);
    expect(direct.stdout).toBe("ok\n");
    expect(direct.stderr).toBe("err\n");
    expect(direct.timedOut).toBe(false);
    expect(direct.cancelled).toBe(false);

    // Shell metacharacters are passed as literal arguments, never interpreted.
    const literal = await runner({
      command: "bun -e",
      argv: [BUN, "-e", "console.log(process.argv[1])", "a;echo injected|cat"],
      cwd: tmpdir(),
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
      env: {},
    });
    expect(literal.stdout.trim()).toBe("a;echo injected|cat");
  });

  test("passes only the allowlisted base env plus the request env diff", async () => {
    const runner = createProcessRunner({
      baseEnv: { PATH: process.env.PATH ?? "" },
    });
    const result = await runner({
      command: "bun -e",
      argv: [
        BUN,
        "-e",
        "console.log(JSON.stringify({added: process.env.MARS_TEST_VAR ?? null, inherited: process.env.MARS_SHOULD_NOT_EXIST ?? null}))",
      ],
      cwd: tmpdir(),
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
      env: { MARS_TEST_VAR: "visible-value" },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      added: "visible-value",
      inherited: null,
    });

    // Approval card masking: secret-looking env names hide values; others show.
    const masked = maskEnvDiff({
      API_KEY: "super-secret",
      AUTH_TOKEN: "token-secret",
      DB_PASSWORD: "pw-secret",
      APP_SECRET: "secret-value",
      PLAIN_SETTING: "visible",
    });
    expect(masked).toEqual({
      API_KEY: "[masked]",
      AUTH_TOKEN: "[masked]",
      DB_PASSWORD: "[masked]",
      APP_SECRET: "[masked]",
      PLAIN_SETTING: "visible",
    });
    const card = buildApprovalCard({
      request: {
        session_id: "s",
        request_id: "r",
        command: "echo hi",
        argv: ["echo", "hi"],
        cwd: "/tmp",
        purpose: "test",
        env_diff: { API_KEY: "super-secret", PLAIN_SETTING: "visible" },
        timeout_secs: 30,
        output_cap: 2048,
      },
      baseName: "Studio Mac",
      policy: "full",
    });
    expect(card).toEqual({
      argv: ["echo", "hi"],
      cwd: "/tmp",
      env_diff: { API_KEY: "[masked]", PLAIN_SETTING: "visible" },
      timeout_secs: 30,
      output_cap: 2048,
      base_name: "Studio Mac",
      policy: "full",
      no_os_isolation: true,
    });
    expect(JSON.stringify(card)).not.toContain("super-secret");
  });

  test("times out, sends SIGTERM then SIGKILL, and kills the process group", async () => {
    const result = await runScript("setInterval(() => {}, 1000);", {
      timeoutMs: 250,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(result.durationMs).toBeLessThan(4_000);

    // A command that ignores SIGTERM is killed after the grace period.
    const stubborn = await runScript(
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
      { timeoutMs: 200, killGraceMs: 200 },
    );
    expect(stubborn.timedOut).toBe(true);
    expect(stubborn.durationMs).toBeGreaterThanOrEqual(300);
    expect(stubborn.durationMs).toBeLessThan(4_000);

    // A child and its descendant are both killed with the process group.
    const dir = mkdtempSync(join(tmpdir(), "mars-runner-pg-"));
    try {
      const pidFile = join(dir, "child.pid");
      const script = `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        setInterval(() => {}, 1000);
      `;
      const grouped = await runScript(script, { timeoutMs: 600 });
      expect(grouped.timedOut).toBe(true);
      expect(existsSync(pidFile)).toBe(true);
      const childPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isInteger(childPid)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("cancels through AbortSignal promptly and reports cancelled", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const promise = runScript(
      "console.log('started'); setInterval(() => {}, 1000);",
      {
        timeoutMs: 10_000,
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 150);
    const result = await promise;
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBe(-1);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(result.stdout).toContain("started");
    expect(controller.signal.aborted).toBe(true);
  });

  test("truncates output above the cap with a clear marker and streams bounded chunks", async () => {
    const chunks: string[] = [];
    const result = await runScript("process.stdout.write('x'.repeat(50000));", {
      maxOutputBytes: 1000,
      onOutput: (_stream, chunk) => chunks.push(chunk),
    });
    expect(result.exitCode).toBe(0);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(1000);
    expect(result.stdout).toContain("[output truncated]");
    expect(result.stdout).toBe(
      result.stdout.slice(0, result.stdout.indexOf(OUTPUT_TRUNCATED_MARKER)) +
        OUTPUT_TRUNCATED_MARKER.slice(0, 1000),
    );
    expect(chunks.join("")).toContain("[output truncated]");
    expect(Buffer.byteLength(chunks.join(""), "utf8")).toBeLessThanOrEqual(
      1000,
    );
  });

  test("feeds bounded stdin and rejects oversize stdin", async () => {
    const runner = createProcessRunner();
    const ok = await runner({
      command: "bun -e",
      argv: [
        BUN,
        "-e",
        "let s=''; process.stdin.on('data', (d) => s += d); process.stdin.on('end', () => console.log('got:' + s));",
      ],
      cwd: tmpdir(),
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
      env: {},
      stdin: "input-data",
    });
    expect(ok.stdout.trim()).toBe("got:input-data");

    let caught: unknown;
    try {
      await runner({
        command: "bun -e",
        argv: [BUN, "-e", "1"],
        cwd: tmpdir(),
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        env: {},
        stdin: "x".repeat(MAX_STDIN_BYTES + 1),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "The command input is above the 64 KiB limit.",
    );
  });

  test("a missing executable rejects and executeApproved maps it to runnerFailed and burns the approval", async () => {
    const runner = createProcessRunner();
    let caught: unknown;
    try {
      await runner({
        command: "does-not-exist",
        argv: ["/nonexistent-mars-command-xyz"],
        cwd: tmpdir(),
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        env: {},
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);

    const identity = generateHostIdentity();
    const record: PairedBaseRecord = {
      base_id: "base-1234",
      name: "Test Base",
      host_public_key: identity.publicKey,
      desktop_public_key: "x",
      safety_phrase: "amber-fox-42",
      policy: "full",
      folders: [
        { path: tmpdir(), mode: "rw", granted_at: new Date().toISOString() },
      ],
      paired_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      revoked_at: null,
      version: 1,
    };
    const session = createBaseSession(record, 1_000);
    if (!session.ok) throw new Error("session");
    expect(setLocalConsent(session.state, true, LOCAL_USER, 1_000).ok).toBe(
      true,
    );
    const req: ExecRequest = {
      session_id: session.state.session_id,
      request_id: "req-missing",
      command: "/nonexistent-mars-command-xyz",
      argv: ["/nonexistent-mars-command-xyz"],
      cwd: tmpdir(),
      purpose: "missing binary",
    };
    const requested = requestApproval(session.state, req, 1_100);
    if (!requested.ok) throw new Error("approval");
    expect(approve(session.state, requested.token, LOCAL_USER, 1_200).ok).toBe(
      true,
    );
    const ran = await executeApproved(session.state, requested.token, req, {
      runner,
      nowMs: 1_300,
      timeoutMs: 1000,
      maxOutputBytes: 1024,
    });
    expect(ran.ok).toBe(false);
    if (!ran.ok) {
      expect(ran.error).toBe("The command could not be started.");
      expect(ran.approval_burned).toBe(true);
    }
  });
});
