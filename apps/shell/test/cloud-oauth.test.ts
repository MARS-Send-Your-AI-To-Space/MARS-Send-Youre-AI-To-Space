import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCloud } from "../src/main/cloud";
import { configuredProviders } from "../src/main/cloud-config";
import { browserCode } from "../src/main/cloud-oauth";

test("only configured supported providers can be shown", () => {
  expect(configuredProviders(undefined)).toEqual([]);
  expect(
    configuredProviders("google, github,google,other,apple,azure"),
  ).toEqual(["google", "github", "apple", "azure"]);
});

test("browser sign-in ignores unrelated requests and handles denial and cancellation", async () => {
  const controller = new AbortController();
  let status = 0;
  let scopes = "";
  await expect(
    browserCode(
      "https://example.invalid",
      "azure",
      async (url) => {
        const params = new URL(url).searchParams;
        scopes = params.get("scopes") ?? "";
        const redirect = String(params.get("redirect_to"));
        status = (await fetch(redirect + "-other?code=test")).status;
        await fetch(redirect + "?error=access_denied");
      },
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(status).toBe(404);
  expect(scopes).toBe("email");
  await expect(
    browserCode(
      "https://example.invalid",
      "apple",
      async () => controller.abort(),
      controller.signal,
    ),
  ).rejects.toThrow();
});

test("PKCE sign-in requires project and account confirmation before cloud sync", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-social-"));
  const workspace = createHash("sha256").update("local").digest("hex");
  const request = { action: "oauth", provider: "google", workspace };
  const user = { id: randomUUID(), email: "fixture@example.org" };
  let uploads = 0;
  let opened = 0;
  let challenge: string | null = null;
  let approved = false;
  const project = "local";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname + search === "/auth/v1/token?grant_type=pkce") {
        const body = (await req.json()) as {
          auth_code: string;
          code_verifier: string;
        };
        if (
          body.auth_code !== "fixture" ||
          createHash("sha256")
            .update(body.code_verifier)
            .digest("base64url") !== challenge
        )
          return new Response(null, { status: 400 });
        return Response.json({
          user,
          access_token: "test-access",
          refresh_token: "test-refresh",
          expires_in: 3600,
        });
      }
      if (pathname === "/auth/v1/otp") return Response.json({});
      if (req.headers.get("authorization") !== "Bearer test-access")
        return new Response(null, { status: 401 });
      if (pathname === "/rest/v1/mars_sessions") return Response.json([]);
      if (pathname === "/rest/v1/rpc/mars_save") {
        uploads++;
        return Response.json(true);
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const cloud = await openCloud({
      directory,
      origin: server.url.origin,
      publishableKey: "fixture",
      tasks: async () => [],
      workspace: () => ({ workspace: project }),
      oauth: {
        providers: ["google"],
        async open(url) {
          opened++;
          const { searchParams: params, pathname } = new URL(url);
          if (
            pathname !== "/auth/v1/authorize" ||
            params.get("provider") !== "google" ||
            params.get("code_challenge_method") !== "s256"
          )
            throw new Error();
          challenge = params.get("code_challenge");
          await fetch(params.get("redirect_to") + "?code=fixture");
        },
        confirm: async (email, path) =>
          approved && email === user.email && path === "local",
      },
    });
    await cloud({ ...request, provider: "github" });
    await cloud({ ...request, workspace: "a".repeat(64) });
    expect(opened).toBe(0);
    expect((await cloud(request)).message).toContain("cancelled");
    expect(uploads).toBe(0);
    approved = true;
    const result = await cloud(request);
    expect(result.phase).toBe("connected");
    expect(uploads).toBe(1);
    expect(JSON.stringify(result)).not.toContain("test-access");
    expect(
      await readFile(join(directory, "cloud-account.json"), "utf8"),
    ).not.toContain("test-refresh");
    await cloud({ action: "disconnect" });
    user.id = randomUUID();
    expect((await cloud(request)).message).toContain("another identity");
    expect(uploads).toBe(1);
    await cloud({ action: "email", email: user.email });
    expect((await cloud(request)).phase).toBe("code");
    expect(opened).toBe(3);
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});
