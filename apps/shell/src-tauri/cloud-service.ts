import { readBoundedUtf8 } from "@mars/contracts/bounded-read";
import { z } from "zod";
import { redactChatText } from "../src/gen-ui/redaction";
import { cloudChat } from "../src/main/cloud-chat";
import { launchCloudConfig } from "../src/main/cloud-config";
import { browserCode } from "../src/main/cloud-oauth";
import { AssistantSessionSchema } from "../src/shared/assistant";

const session = z.object({
  user: z.object({ id: z.string().uuid(), email: z.string().email().max(254) }),
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192),
});
const generation = z.number().int().nonnegative();
const task = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    title: z.string().max(100),
    request: z.string().max(32_000),
    status: z.string().max(64),
    revision: generation,
  })
  .strict();
const snapshot = z
  .object({
    version: z.literal(1),
    chats: z.array(AssistantSessionSchema).max(50),
    tasks: z.array(task).max(200),
  })
  .strict();
const rows = z
  .array(
    z.object({
      revision: z.number().int().positive(),
      generation: generation.default(0),
      payload: snapshot.nullable(),
    }),
  )
  .max(1);

export async function cloudCall(request: Record<string, unknown>) {
  if (request.action === "project") {
    return snapshot.shape.chats.parse(request.chats).map((chat) =>
      cloudChat(chat, {
        mask: (text) => redactChatText(text, []),
        omitted: () => false,
      }),
    );
  }
  const config = launchCloudConfig(process.env);
  if (!config) return null;
  if (request.action === "status") return config.providers;
  const token = typeof request.token === "string" ? request.token : undefined;
  const { origin, publishableKey } = config;
  const api = async (path: string, body?: unknown, token?: string) => {
    const response = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
      headers: {
        apikey: publishableKey,
        "Content-Type": "application/json",
        ...(token ? { Authorization: ["Bearer", token].join(" ") } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error("Cloud service unavailable");
    return JSON.parse(await readBoundedUtf8(response, 8_000_000));
  };
  const authenticate = async (path: string, body: unknown) => ({
    ...session.parse(await api(path, body)),
    origin,
  });
  switch (request.action) {
    case "email":
      await api("/auth/v1/otp", { email: request.email, create_user: true });
      return true;
    case "verify":
      return authenticate("/auth/v1/verify", {
        email: request.email,
        token: request.code,
        type: "email",
      });
    case "oauth": {
      const provider = config.providers.find(
        (provider) => provider === request.provider,
      );
      if (!provider) return null;
      const body = await browserCode(
        origin,
        provider,
        async (url) => {
          const command =
            process.platform === "darwin"
              ? ["open", url]
              : process.platform === "win32"
                ? ["explorer.exe", url]
                : ["xdg-open", url];
          Bun.spawn(command, {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }).unref();
        },
        AbortSignal.timeout(180_000),
      );
      return authenticate("/auth/v1/token?grant_type=pkce", body);
    }
    case "refresh":
      return authenticate("/auth/v1/token?grant_type=refresh_token", {
        refresh_token: request.token,
      });
    case "pull":
      return (
        rows.parse(
          await api("/rest/v1/mars_sessions?select=*", undefined, token),
        )[0] ?? null
      );
    case "generation":
      return (
        z
          .array(z.object({ generation }))
          .max(1)
          .parse(
            await api(
              "/rest/v1/mars_sessions?select=generation",
              undefined,
              token,
            ),
          )[0]?.generation ?? 0
      );
    case "save":
      return z.boolean().parse(
        await api(
          "/rest/v1/rpc/mars_save",
          {
            expected: request.revision,
            snapshot: snapshot.parse(request.snapshot),
            ...(request.generation
              ? { expected_generation: request.generation }
              : {}),
          },
          token,
        ),
      );
    case "delete":
      return z
        .boolean()
        .parse(
          await api(
            "/rest/v1/rpc/mars_delete_history",
            { expected_generation: request.generation },
            token,
          ),
        );
    default:
      return null;
  }
}
