import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { type CloudProvider, providers } from "../shared/cloud";

export function configuredProviders(value: string | undefined) {
  const enabled = value?.split(",").map((name) => name.trim());
  return providers.filter((provider) => enabled?.includes(provider));
}

export async function browserCode(
  origin: string,
  provider: CloudProvider,
  open: (url: string) => Promise<void>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const verifier = randomBytes(32).toString("base64url");
  const path = "/mars-auth/" + randomBytes(24).toString("hex");
  const server = createServer();
  try {
    return await new Promise<{ auth_code: string; code_verifier: string }>(
      (resolve, reject) => {
        const cancel = () => reject(new Error("Sign-in cancelled"));
        signal.addEventListener("abort", cancel, { once: true });
        server.once("close", () => signal.removeEventListener("abort", cancel));
        server.once("error", cancel);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (!address || typeof address === "string" || signal.aborted)
            return cancel();
          const host = "127.0.0.1:" + address.port;
          const redirect = "http://" + host + path;
          server.on("request", (req, res) => {
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Referrer-Policy", "no-referrer");
            res.setHeader("Connection", "close");
            if (
              req.method !== "GET" ||
              req.headers.host !== host ||
              !req.url?.startsWith(path + "?")
            ) {
              res.writeHead(404).end();
              return;
            }
            const query = new URLSearchParams(req.url.slice(path.length + 1));
            const code = query.get("code");
            if (
              !code ||
              query.getAll("code").length !== 1 ||
              query.has("error")
            ) {
              res.end(
                "Sign-in did not finish. Return to MARS to retry.",
                cancel,
              );
              return;
            }
            res.end(
              "Return to MARS to confirm your account. You can close this tab.",
              () => resolve({ auth_code: code, code_verifier: verifier }),
            );
          });
          const url = new URL("/auth/v1/authorize", origin);
          url.searchParams.set("provider", provider);
          url.searchParams.set("redirect_to", redirect);
          url.searchParams.set(
            "code_challenge",
            createHash("sha256").update(verifier).digest("base64url"),
          );
          url.searchParams.set("code_challenge_method", "s256");
          if (provider === "azure") url.searchParams.set("scopes", "email");
          void open(url.href).catch(cancel);
        });
      },
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
