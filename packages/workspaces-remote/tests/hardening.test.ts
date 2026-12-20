import { expect, test } from "bun:test";
import { WorkspacePolicyError } from "@mars/workspaces";
import { createAgentServerClient } from "../src/client";
import { context, SOURCE_FILES } from "./conformance";
import { remoteFixture } from "./fixtures";

const budget = {
  max_tokens: 1,
  max_usd: 0,
  max_duration_ms: 10_000,
  max_depth: 1,
  max_concurrency: 1,
};

test("Agent Server client honors Retry-After on 429 and clamps to requestTimeoutMs", async () => {
  const timestamps: number[] = [];
  let calls = 0;
  const client = createAgentServerClient({
    url: "https://agent.invalid",
    apiKey: "fixture-key",
    retries: 2,
    retryDelayMs: 5,
    requestTimeoutMs: 60,
    fetch: async () => {
      timestamps.push(Date.now());
      calls += 1;
      if (calls === 1) {
        return new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0.04" },
        });
      }
      if (calls === 2) {
        // Huge Retry-After must be clamped to requestTimeoutMs (60ms), not 3600s.
        return new Response("still busy", {
          status: 429,
          headers: { "retry-after": "3600" },
        });
      }
      return Response.json({
        title: "OpenHands Agent Server",
        version: "1.59.0",
      });
    },
  });
  await client.verify();
  expect(calls).toBe(3);
  expect((timestamps[1] ?? 0) - (timestamps[0] ?? 0)).toBeGreaterThanOrEqual(
    25,
  );
  expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeGreaterThanOrEqual(
    45,
  );
  expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeLessThan(1_000);
});

test("remote reads discard an interrupted body and retry the same file", async () => {
  const downloads: string[] = [];
  let armed = false;
  let receivedHeaders = false;
  async function interruptedDownload(init: RequestInit) {
    const partial = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial"));
            },
          }),
        ),
    });
    try {
      const response = await fetch(partial.url, init);
      receivedHeaders = response.status === 200;
      return response;
    } finally {
      // Drop the socket after headers, before the body is complete.
      await partial.stop(true);
    }
  }
  const fx = await remoteFixture({
    client: {
      retries: 1,
      fetch: async (input, init) => {
        if (armed && new URL(input).pathname === "/api/file/download") {
          downloads.push(input);
          if (downloads.length === 1) return interruptedDownload(init);
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "interrupted-download");
    armed = true;
    const ref = await fx.provider.read(context, ws, "README.md");
    expect(receivedHeaders).toBe(true);
    expect(downloads).toHaveLength(2);
    expect(downloads[1]).toBe(downloads[0]);
    expect(await fx.artifacts.get(context, ref)).toEqual(
      new TextEncoder().encode(SOURCE_FILES["README.md"]),
    );
  } finally {
    await fx.close();
  }
}, 30_000);

test("pre-aborted remote execute does not start a remote command", async () => {
  let commandStarts = 0;
  let armed = false;
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        if (armed && input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("should-not-run")) commandStarts += 1;
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "preabort-remote");
    const controller = new AbortController();
    controller.abort(new Error("cancelled before dispatch"));
    armed = true;
    const result = await fx.provider.execute(
      context,
      ws,
      ["echo", "should-not-run"],
      budget,
      { signal: controller.signal },
    );
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
    expect(commandStarts).toBe(0);
  } finally {
    await fx.close();
  }
}, 30_000);

for (const response of ["transport error", "late success"]) {
  test(`cancellation during an output poll wins over a ${response}`, async () => {
    const controller = new AbortController();
    let polls = 0;
    let polling = false;
    const fx = await remoteFixture({
      client: {
        fetch: async (input, init): Promise<Response> => {
          if (input.endsWith("/start_bash_command")) {
            polling =
              typeof init.body === "string" &&
              init.body.includes("poll-cancel");
          }
          if (!polling || !input.includes("/bash_events/search"))
            return fetch(input, init);
          polls++;
          if (response === "transport error") {
            controller.abort();
            throw new Error("aborted");
          }
          // Buffer the completed page so abort cannot interrupt its delivery.
          await fx.fake.waitForCommands();
          const page = await (await fetch(input, init)).bytes();
          controller.abort();
          return new Response(page);
        },
      },
    });
    try {
      const ws = await fx.provider.prepare(context, "cancel-output");
      const result = await fx.provider.execute(
        context,
        ws,
        ["echo", "poll-cancel"],
        budget,
        { signal: controller.signal },
      );
      expect(polls).toBe(1);
      expect(result.cancelled).toBe(true);
      expect(result.exit_code).toBe(130);
      expect(await fx.artifacts.get(context, result.stdout)).toHaveLength(0);
      expect(
        fx.fake.log.some(
          (entry) => entry.route === "/api/bash/bash_commands/{id}/stop",
        ),
      ).toBe(true);
    } finally {
      await fx.close();
    }
  }, 30_000);
}

test("remote runCheck rejects invalid timeouts and stop aborts an in-flight check", async () => {
  let checkStarted!: () => void;
  const checkStartedPromise = new Promise<void>((resolve) => {
    checkStarted = resolve;
  });
  const fx = await remoteFixture({
    client: {
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("sleep") && body.includes("'10'")) checkStarted();
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-check-stop");
    for (const badTimeout of [0, -1, Number.NaN, 2.5]) {
      await expect(
        fx.provider.runCheck(context, ws, {
          argv: ["true"],
          overlay: [],
          timeoutMs: badTimeout,
        }),
      ).rejects.toBeInstanceOf(WorkspacePolicyError);
    }

    const pending = fx.provider.runCheck(context, ws, {
      argv: ["sleep", "10"],
      overlay: [],
      timeoutMs: 5_000,
    });
    await checkStartedPromise;
    await fx.provider.stop(context, ws);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote output poll Retry-After does not bypass command deadline or report late success", async () => {
  let inject429 = false;
  let searchPolls = 0;
  const fx = await remoteFixture({
    client: {
      retries: 2,
      requestTimeoutMs: 5_000,
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("echo") && body.includes("ok")) inject429 = true;
        }
        if (inject429 && input.includes("/bash_events/search")) {
          searchPolls += 1;
          if (searchPolls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "5" },
            });
          }
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-retry-deadline");
    const startedAt = Date.now();
    const result = await fx.provider.runCheck(context, ws, {
      argv: ["echo", "ok"],
      overlay: [],
      timeoutMs: 120,
    });
    const elapsed = Date.now() - startedAt;
    expect(result.timed_out).toBe(true);
    expect(result.exit_code).toBe(124);
    expect(elapsed).toBeLessThan(2_000);
  } finally {
    await fx.close();
  }
}, 30_000);

test("remote output poll Retry-After aborts immediately when stop is requested", async () => {
  let inject429 = false;
  let saw429!: () => void;
  const saw429Promise = new Promise<void>((resolve) => {
    saw429 = resolve;
  });
  let injected = false;
  const fx = await remoteFixture({
    client: {
      retries: 2,
      requestTimeoutMs: 5_000,
      fetch: async (input, init) => {
        if (input.endsWith("/start_bash_command")) {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes("echo") && body.includes("ok")) inject429 = true;
        }
        if (inject429 && !injected && input.includes("/bash_events/search")) {
          injected = true;
          saw429();
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "5" },
          });
        }
        return fetch(input, init);
      },
    },
  });
  try {
    const ws = await fx.provider.prepare(context, "remote-retry-stop");
    const startedAt = Date.now();
    const pending = fx.provider.runCheck(context, ws, {
      argv: ["echo", "ok"],
      overlay: [],
      timeoutMs: 10_000,
    });
    await saw429Promise;
    await fx.provider.stop(context, ws);
    const result = await pending;
    const elapsed = Date.now() - startedAt;
    expect(result.cancelled).toBe(true);
    expect(result.exit_code).toBe(130);
    expect(elapsed).toBeLessThan(2_000);
  } finally {
    await fx.close();
  }
}, 30_000);
